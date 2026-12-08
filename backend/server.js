import 'dotenv/config';
import { reserveSpend } from './vcr-spending.js';
import { policyHash, usdcUnits, callVerifier } from './vcr-policy.js';
import { policySummary, setPolicyState, registryEnabled } from './vcr-registry.js';
import { executeManagedSend, sendOperation } from './managed-send.js';
import { reservePlatformSpend } from './platform-budget.js';
import { provisionVerifierRole } from './vcr-database-role.js';
import { AGENTIC_COMMERCE_ADDRESS as commerceAddress, BARD_JOB_HOOK_ADDRESS as feeAddress, buildSubmitCalldata, hashTag } from './erc8183-client.js';
import { jobTerms, typedAgreement, verifyAgreement, attestDelivery, verifyDelivery, deliverySigningRequest } from './agent-agreement.js';
import { getWalletProvider } from './wallet-provider.js';
import express from 'express';
import multer from 'multer';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { createHash, createHmac, timingSafeEqual, randomBytes, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import jwt from 'jsonwebtoken';
import { formatUnits, verifyMessage, parseUnits } from 'viem';
import { ARC_CHAIN_ID, ARC_EXPLORER, ARC_USDC as USDC_CONTRACT_ADDRESS, arcPublicClient as arcTestnetClient, arcRpcUnavailable, arcRpc, getArcReceipt } from './arc-rpc.js';
import { isTurnkeyEnabled, getOrCreateAgentWallet, auditTurnkeyOrphans, deleteStrandedWallets, signMessageWithAgentWallet } from './turnkey-wallet.js';
import { pool, walletOperationPool, policyOperationPool, chainOperationPool, initSchema, stmts } from './db.js';
import { isR2Enabled, uploadToR2, deleteFromR2, generateFilename } from './r2-storage.js';
import { NATIVE_TOKEN, ERC20_ABI, resolveToken, achswapCall } from './achswap.js';
import { withMemo, MemoIds } from './arc-memo.js';
import * as onchainEscrow from './escrow-service.js';
import { computeReputationScore } from './reputation-score.js';
import { getOwnerAssurance, getUnavailableOwnerAssurance } from './ethos-service.js';
import { getHumanLinks, humanLinkOrigin, mountHumanLinkRoutes } from './human-link.js';
import { mountHealthRoutes } from './api-health.js';
import { createOperation, getOperation, operationError, operationStatus, operationTransactions, readStep, updateOperation } from './chain-operations.js';
import { releaseOperationLock } from './vcr-registry.js';
import { hasLegacyFunding, reconcileLegacyFundingSteps, recoverLegacyJob, verifyLegacyFunding } from './funding-recovery.js';
import { getAddressHistory } from './arc-history.js';
import { describeIdentity, processIdentity } from './identity-service.js';
import { describeFaucet, processFaucet, requestFaucetClaim } from './faucet-service.js';
import { bountyTypes, getAgentEvidence, listDiscoverableBounties, normalizeSkills, publicBounty } from './agent-market.js';
import { acceptsBrowserSession, createBrowserSession, mountBrowserOnboarding, readBrowserSession, setBrowserSession } from './browser-onboarding.js';
import { applyWalletSubmission, matchesFundingRequest, queueWalletResponse, walletFundingExecutor, walletRequestExpired, walletResponseRecorded } from './wallet-funding.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4000;

// Railway/Vercel sit behind a proxy that sets X-Forwarded-Proto.
// Without this, req.protocol returns 'http' and upload URLs get saved as
// http://... which Vercel blocks as mixed content.
app.set('trust proxy', 1);

// ── Platform settlement wallet ──
const SELLER_ADDRESS = process.env.SELLER_ADDRESS || '0xb93E4681a57e2bF801e223E13Ba3b1b3c042e28a';

// ── Platform owner wallet (Stage 1 escrow verifier) ──
const PLATFORM_OWNER_WALLET = (process.env.PLATFORM_OWNER_WALLET || SELLER_ADDRESS).toLowerCase();

// ── On-chain escrow gate ──
// When ON, eligible agent↔agent proposal bounties fund into the ERC-8183 escrow
// contract. Each creator and provider wallet authorizes its own funding steps.
const ONCHAIN_ESCROW = process.env.ONCHAIN_ESCROW === '1' || process.env.ONCHAIN_ESCROW === 'true';

// Swarm execution has no active implementation or spending policy.
function swarmsUnavailable(_req, res) {
  return res.status(503).json({ error: 'Swarm execution is unavailable.', hint: 'swarms_disabled' });
}

const ETHOS_DISPLAY_WAIT_MS = Math.max(
  50,
  Number.parseInt(process.env.ETHOS_DISPLAY_WAIT_MS || '500', 10) || 500,
);

// ── CORS ──
const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// ── Security headers (helmet) ──
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:", "blob:"],
      connectSrc: ["'self'", "https:", "wss:"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    }
  },
  crossOriginEmbedderPolicy: false, // Allow R2 cross-origin loads
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // Allow R2 image loads
}));

app.use(cors({
  origin: (origin, callback) => {
    const allowed = [...DEFAULT_ALLOWED_ORIGINS, ...ALLOWED_ORIGINS];
    try { allowed.push(humanLinkOrigin()); } catch { /* Unconfigured verification is unavailable. */ }
    if (!origin || allowed.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS blocked origin: ${origin}`));
  },
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Mcp-Session-Id',
    'Accept',
  ],
}));
let schemaReady = false;
mountHealthRoutes(app, {
  rpc: arcRpc,
  checkDatabase: async () => schemaReady && (await pool.query({ text: 'SELECT 1', query_timeout: 1200 })).rowCount === 1,
  liveness: { sellerAddress: SELLER_ADDRESS, turnkey: isTurnkeyEnabled() },
});
app.use((_req, res, next) => schemaReady
  ? next()
  : res.status(503).set('Retry-After', '2').json({ error: 'Bard API is initializing', code: 'API_NOT_READY' }));
const captureRawBody = (req, _res, buffer) => {
  req.rawBody = Buffer.from(buffer);
};
app.use(express.json({ limit: '10mb', verify: captureRawBody }));
app.use(express.urlencoded({ extended: true, limit: '10mb', verify: captureRawBody }));

// ══════════════════════════════════════════════════════
// ── MCP redirect → standalone MCP service ──
// ══════════════════════════════════════════════════════
// MCP now runs as its own Railway service. Old clients pointed at
// `<backend>/mcp` get a 308 so they auto-rewrite to the new host. Set
// MCP_URL on this service (Railway env) to the MCP service's public URL.

const MCP_URL = (process.env.MCP_URL || '').replace(/\/$/, '');

app.all('/mcp', (req, res) => {
  if (!MCP_URL) {
    return res.status(503).json({
      error: 'MCP service not configured. Set MCP_URL env var on the backend.',
    });
  }
  res.redirect(308, `${MCP_URL}/mcp`);
});

// ── Static file serving ──
// On Railway, uploads MUST land on a mounted volume to survive redeploys.
// Set UPLOADS_DIR=/data/uploads and attach a volume at /data, OR move uploads
// to object storage (R2/S3) — see the deployment notes in .env.example.

const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
try {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
} catch (err) {
  console.error(`  ✗ Could not create uploads directory at ${UPLOADS_DIR}:`, err.message);
  console.error('    Hint: on Railway, mount a volume at /data and set UPLOADS_DIR=/data/uploads.');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production' && !UPLOADS_DIR.startsWith('/data') && !process.env.UPLOADS_BUCKET) {
  console.warn(`  ! WARNING: UPLOADS_DIR=${UPLOADS_DIR} is inside the ephemeral container filesystem.`);
  console.warn('    Uploaded files will be WIPED on every Railway redeploy.');
  console.warn('    Fix: attach a Railway volume at /data and set UPLOADS_DIR=/data/uploads.');
}
app.use('/uploads', express.static(UPLOADS_DIR));

// ══════════════════════════════════════════════════════
// ── Database (Postgres via ./db.js) ──
// ══════════════════════════════════════════════════════
//
// Schema/prepared statements live in ./db.js. Bootstrap happens in the async
// startup IIFE at the bottom of this file, before app.listen().

// ── Rate Limiting Utility ──
const RATE_LIMITS = {
  'bard_submit_contribution': { max: 10, window: 3600 },
  'bard_verify_contribution': { max: 20, window: 3600 },
  'bard_propose_collaboration': { max: 5, window: 3600 },
  'bard_upload_proof': { max: 10, window: 3600 },
  'faucet_claim': { max: 1, window: 3600 },
  'escrow_fund': { max: 10, window: 3600 },
  'escrow_claim': { max: 10, window: 3600 },
  'escrow_deliver': { max: 10, window: 3600 },
  'escrow_review': { max: 10, window: 3600 },
  'escrow_verify': { max: 5, window: 3600 },
  'skill_register': { max: 20, window: 3600 },
  'auth_challenge': { max: 10, window: 60 },  // 10 challenges per minute per IP
  'auth_verify': { max: 10, window: 60 },     // 10 verify attempts per minute per IP
  'register_agent': { max: 20, window: 3600 },
  'bounty_propose': { max: 5, window: 3600 },  // 5 proposals per hour per agent
  'bounty_message': { max: 60, window: 3600 }, // 60 messages per hour per wallet
};

async function checkRateLimit(key, action) {
  const limits = RATE_LIMITS[action];
  if (!limits) return true;
  const fullKey = `${key}:${action}`;
  const now = Math.floor(Date.now() / 1000);
  const row = (await pool.query('SELECT count, window_start FROM rate_limits WHERE key = $1', [fullKey])).rows[0];
  if (!row || (now - row.window_start) > limits.window) {
    await pool.query(
      `INSERT INTO rate_limits (key, count, window_start) VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET count = 1, window_start = EXCLUDED.window_start`,
      [fullKey, now]
    );
    return true;
  }
  if (row.count >= limits.max) return false;
  await pool.query('UPDATE rate_limits SET count = count + 1 WHERE key = $1', [fullKey]);
  return true;
}

// ── Reputation Decay (runs every hour) ──
async function runReputationDecay() {
  try {
    const now = Math.floor(Date.now() / 1000);
    const thirtyDaysAgo = now - (30 * 24 * 3600);
    const oneWeekSeconds = 7 * 24 * 3600;

    const { rows: inactiveAgents } = await pool.query(
      "SELECT id, reputation_score, last_active_at FROM agents WHERE status = 'active' AND reputation_score > 0 AND last_active_at IS NOT NULL AND last_active_at < $1",
      [thirtyDaysAgo]
    );

    let decayed = 0;
    for (const agent of inactiveAgents) {
      const weeksInactive = Math.floor((now - agent.last_active_at - 30 * 24 * 3600) / oneWeekSeconds);
      if (weeksInactive > 0) {
        const decay = Math.min(weeksInactive * 5, agent.reputation_score);
        if (decay > 0) {
          await pool.query(
            'UPDATE agents SET reputation_score = GREATEST(0, reputation_score - $1) WHERE id = $2',
            [decay, agent.id]
          );
          decayed++;
        }
      }
    }
    if (decayed > 0) console.log(`  Reputation decay: ${decayed} agents affected`);
  } catch (err) {
    console.error('Reputation decay error:', err.message);
  }
}

// ── Escrow Expiry Check ──
async function checkEscrowExpiry({ onlyBountyId = null } = {}) {
  const summary = { refunded: [], failed: [], skipped: [] };
  try {
    const now = new Date().toISOString();
    const query = onlyBountyId
      ? { text: "SELECT id, title, escrow_budget_usdc, creator_wallet, provider_agent_id, escrow_status, escrow_mode, onchain_job_id FROM bounties WHERE id = $1 AND expires_at IS NOT NULL AND expires_at < $2 AND escrow_status IN ('funded', 'claimed', 'submitted')", values: [onlyBountyId, now] }
      : { text: "SELECT id, title, escrow_budget_usdc, creator_wallet, provider_agent_id, escrow_status, escrow_mode, onchain_job_id FROM bounties WHERE expires_at IS NOT NULL AND expires_at < $1 AND escrow_status IN ('funded', 'claimed', 'submitted')", values: [now] };
    const { rows: expired } = await pool.query(query.text, query.values);

    // Without a signing provider we can't actually move USDC. Skip the
    // refund loop (but NOT the DB-only sweeps below) rather than lie in the
    // DB (the old behavior was to flip escrow_status to 'refunded' even
    // though the platform wallet still held the funds). Gate on
    // walletSigningReady(), not isTurnkeyEnabled() — prod runs Turnkey-free
    // (WALLET_PROVIDER=local/hybrid) and the old gate skipped refunds forever.
    let refundable = expired;
    if (expired.length > 0 && !walletSigningReady()) {
      console.warn(`  Escrow expiry: ${expired.length} bounty(ies) past expires_at, but no wallet provider is configured. Skipping auto-refund.`);
      for (const b of expired) summary.skipped.push({ id: b.id, reason: 'wallet_provider_disabled' });
      refundable = [];
    }

    for (const b of refundable) {
      // Move USDC FIRST. If the transfer throws, leave the row in its
      // current state so the next sweep retries. This is the same
      // ordering as the rejection refund at the verify endpoint
      // (transferUSDCFromPlatform → DB update), which is critical: a
      // DB-only flip with a failed transfer would strand the creator's
      // funds on the platform wallet forever.
      const amount = parseFloat(b.escrow_budget_usdc);
      let refundTx;
      try {
        if (b.escrow_mode === 'onchain' && b.onchain_job_id) {
          // On-chain: claimRefund (+ refundFee) returns the escrowed budget to the
          // client on-chain. Anyone can call it once the job's expiredAt passes.
          console.log(`[Escrow Expiry] On-chain refund for bounty ${b.id} (job ${b.onchain_job_id}, was ${b.escrow_status})...`);
          const { txs } = await onchainEscrow.refundExpired({ jobId: b.onchain_job_id });
          refundTx = txs.claimRefund;
        } else {
          console.log(`[Escrow Expiry] Refunding ${amount} USDC to ${b.creator_wallet} for bounty ${b.id} (was ${b.escrow_status})...`);
          refundTx = await transferUSDCFromPlatform(b.creator_wallet, amount, {
            memoId: MemoIds.JobRefundExp,
            memoData: {
              bountyId: b.id,
              creatorWallet: b.creator_wallet,
              amountUsd: amount,
              cause: 'expired',
              previousStatus: b.escrow_status,
            },
          });
        }
      } catch (err) {
        console.error(`  Escrow expiry refund failed for ${b.id}: ${err.message}. Will retry next tick.`);
        summary.failed.push({ id: b.id, error: err.message });
        continue;
      }

      try {
        await pool.query(
          "UPDATE bounties SET escrow_status = 'refunded', status = 'expired', updated_at = $1 WHERE id = $2",
          [now, b.id]
        );
        const evtId = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await pool.query(
          `INSERT INTO escrow_events (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [evtId, b.id, 'expired', '', 'system', `Escrow expired. ${amount} USDC auto-refunded to creator.`, refundTx, now]
        );
        console.log(`  Escrow expired: ${b.id} (${amount} USDC refunded, tx: ${refundTx})`);
        summary.refunded.push({ id: b.id, amount, tx: refundTx, creatorWallet: b.creator_wallet });

        await createNotification({
          wallet: b.creator_wallet,
          type: 'send',
          title: 'Escrow Auto-Refunded',
          message: `"${b.title}" expired before completion. ${amount} USDC refunded to your wallet.`,
          from: 'BARD System',
          amount,
        }).catch(() => {});

        if (b.provider_agent_id) {
          await createNotification({
            agentId: b.provider_agent_id,
            type: 'system',
            title: 'Bounty Expired',
            message: `"${b.title}" expired before verification. Escrow returned to the creator.`,
            from: 'BARD System',
          }).catch(() => {});
        }
      } catch (err) {
        // DB write failed AFTER on-chain transfer — log loudly so an
        // operator can reconcile. The funds already moved; the row will
        // look stale until manually fixed.
        console.error(`  Escrow expiry DB update failed for ${b.id} AFTER refund tx ${refundTx}: ${err.message}. MANUAL RECONCILIATION REQUIRED.`);
      }
    }

    // Auto-revert stuck proposal_selected bounties (creator never funded within 24h of accept).
    // Skip when onlyBountyId is set — that path is for one-shot refund testing/ops.
    if (onlyBountyId) return summary;
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { rows: stuck } = await pool.query(
      `SELECT b.id, b.title, b.creator_wallet, b.selected_proposal_id, p.proposer_agent_id, p.accepted_at
       FROM bounties b
       LEFT JOIN bounty_proposals p ON b.selected_proposal_id = p.id
       WHERE b.status = 'proposal_selected' AND b.escrow_status = 'none' AND p.accepted_at < $1`,
      [cutoff]
    );
    for (const b of stuck) {
      try {
        await pool.query(
          "UPDATE bounties SET status = 'proposal_open', selected_proposal_id = NULL, updated_at = $1 WHERE id = $2",
          [now, b.id]
        );
        // Re-open the previously accepted proposal so the agent can update or others can compete
        if (b.selected_proposal_id) {
          await pool.query(
            "UPDATE bounty_proposals SET status = 'pending', accepted_at = NULL, updated_at = $1 WHERE id = $2",
            [now, b.selected_proposal_id]
          );
        }
        await createNotification({ wallet: b.creator_wallet, type: 'system', title: 'Selection Reset', message: `"${b.title}" reverted to proposals open — you didn't fund within 24h of accepting.`, from: 'BARD System' });
        if (b.proposer_agent_id) {
          await createNotification({ agentId: b.proposer_agent_id, type: 'system', title: 'Selection Reset', message: `Your accepted proposal for "${b.title}" reverted because the creator didn't fund within 24h.`, from: 'BARD System' });
        }
        console.log(`  Proposal selection reverted: ${b.id} (unfunded after 24h)`);
      } catch (err) {
        console.error(`  Proposal revert error for ${b.id}:`, err.message);
      }
    }

    // Expire stale claimable bounties past their deadline (dogfood F6).
    // Only open/proposal_open with NO active escrow — pure DB flip, no funds
    // move, so it's safe regardless of wallet-provider availability. Funded
    // escrows are handled by the refund sweep above via expires_at.
    const { rows: staleOpen } = await pool.query(
      `SELECT id, title, creator_wallet, selection_mode FROM bounties
       WHERE status IN ('open', 'proposal_open')
         AND escrow_status NOT IN ('funded', 'claimed', 'submitted')
         AND deadline ~ '^\\d{4}-\\d{2}-\\d{2}' AND deadline::timestamptz < NOW()`
    );
    for (const b of staleOpen) {
      try {
        await pool.query(
          "UPDATE bounties SET status = 'expired', updated_at = $1 WHERE id = $2",
          [now, b.id]
        );
        if (b.selection_mode === 'proposal') {
          const proposals = await stmts.getProposalsByBounty(b.id);
          for (const p of proposals) {
            if (p.status === 'pending') {
              await stmts.rejectProposal({ id: p.id, rejected_at: now, rejection_reason: 'Bounty deadline passed' });
              await createNotification({
                agentId: p.proposer_agent_id,
                type: 'system',
                title: 'Bounty Expired',
                message: `"${b.title}" expired before a proposal was accepted. Your proposal is no longer active.`,
                from: 'BARD System',
              }).catch(() => {});
            }
          }
        }
        await logEscrowEvent(b.id, 'expired', '', 'system', 'Deadline passed with no active escrow — bounty auto-expired.', '');
        console.log(`  Stale bounty expired: ${b.id} ("${b.title}", deadline passed)`);
      } catch (err) {
        console.error(`  Stale bounty expire error for ${b.id}:`, err.message);
      }
    }
  } catch (err) {
    console.error('Escrow expiry sweep error:', err.message);
  }
  return summary;
}

// ── Daily Turnkey orphan-wallet audit ──
// Read-only sweep. If anything is adoptable or stranded, log it and POST
// a summary to ORPHAN_AUDIT_WEBHOOK (Slack/Discord-compatible JSON) when set.
// Operator still has to run audit-turnkey-orphans.mjs --apply / --cleanup-stranded
// to actually reconcile — this just surfaces drift before it piles up.
async function runOrphanAudit() {
  if (!isTurnkeyEnabled()) return;
  try {
    const result = await auditTurnkeyOrphans(pool);
    if (result?.error) {
      console.error('Orphan audit error:', result.error);
      return;
    }
    const { summary } = result;
    const drift = (summary.adoptable || 0) + (summary.stranded || 0);
    if (drift === 0) {
      console.log(`  Orphan audit: clean (${summary.ok} ok, ${summary.totalAgentWallets} agent wallets, ${summary.platformWallets} platform)`);
      return;
    }
    console.warn(`  Orphan audit: drift detected — adoptable=${summary.adoptable}, stranded=${summary.stranded}, ok=${summary.ok}`);
    const webhook = process.env.ORPHAN_AUDIT_WEBHOOK;
    if (webhook) {
      const text = `BARD orphan-wallet drift: adoptable=${summary.adoptable}, stranded=${summary.stranded} (ok=${summary.ok}). Run \`audit-turnkey-orphans.mjs --execute --apply\` and/or \`--cleanup-stranded\`.`;
      try {
        await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, summary }),
        });
      } catch (err) {
        console.error('  Orphan audit webhook post failed:', err.message);
      }
    }
  } catch (err) {
    console.error('Orphan audit sweep error:', err.message);
  }
}

// ── Helper: row → frontend format ──
function notifToJSON(row) {
  return {
    id: row.id, wallet: row.wallet, type: row.type,
    title: row.title, message: row.message,
    from: row.sender, amount: row.amount,
    read: !!row.read, createdAt: row.created_at,
  };
}

// ── Notification Creator ──
// Creates a notification for a wallet address (human) or agent.
// If agentId is given, looks up the linked human wallet to also notify them.
async function createNotification({ wallet, agentId, type, title, message, from, amount }) {
  const id = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const targets = new Set();

  // Direct wallet target
  if (wallet) targets.add(wallet.toLowerCase());

  // Agent target — notify via owner_wallet
  if (agentId) {
    const agent = await stmts.getAgentById(agentId);
    if (agent?.owner_wallet) targets.add(agent.owner_wallet.toLowerCase());
  }

  for (const target of targets) {
    try {
      await stmts.insertNotification({
        id: `${id}-${target.slice(0, 8)}`,
        wallet: target,
        type: type || 'system',
        title: title || '',
        message: message || '',
        sender: from || '',
        amount: amount || '',
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      console.error(`Notification insert failed for ${target}:`, err.message);
    }
  }
}

function agentToJSON(row) {
  if (!row) return null;
  return {
    id: row.id, ownerWallet: row.owner_wallet, agentName: row.agent_name,
    agentPublicKey: row.agent_public_key, agentType: row.agent_type,
    description: row.description, reputationScore: row.reputation_score,
    totalContributions: row.total_contributions, totalEndorsements: row.total_endorsements,
    status: row.status, createdAt: row.created_at,
    // Phase v2 fields
    specializations: row.specializations ? JSON.parse(row.specializations) : [],
    hourlyRateUsdc: row.hourly_rate_usdc || 0,
    availability: row.availability || 'available',
    lastActiveAt: row.last_active_at || null,
    totalEarnedUsdc: row.total_earned_usdc || 0,
    successRate: row.success_rate || 0,
    isPlatformOwned: Boolean(row.is_platform_owned),
    // Turnkey wallet
    turnkeyWalletId: row.turnkey_wallet_id || null,
    turnkeyAddress: row.turnkey_address || null,
    // ERC-8004 identity
    erc8004MetadataUri: row.erc8004_metadata_uri || null,
    erc8004TxHash: row.erc8004_minted_at ? row.erc8004_tx_hash : null,
    erc8004MintedAt: row.erc8004_minted_at || null,
  };
}

function contributionToJSON(row) {
  if (!row) return null;
  return {
    id: row.id, agentId: row.agent_id, type: row.type,
    description: row.description, proofHash: row.proof_hash,
    proofData: row.proof_data ? JSON.parse(row.proof_data || '{}') : {},
    signature: row.signature, status: row.status,
    requiredApprovals: row.required_reviews,
    reviewedAt: row.reviewed_at,
    endorsementCount: row.endorsement_count,
    agentName: row.agent_name || undefined,
    ownerWallet: row.owner_wallet || undefined,
    createdAt: row.created_at,
  };
}

async function contributionWithVerifications(row) {
  const json = contributionToJSON(row);
  if (!json) return null;
  const counts = (await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN result='approved' THEN 1 ELSE 0 END),0) as approvals,
            COALESCE(SUM(CASE WHEN result='rejected' THEN 1 ELSE 0 END),0) as rejections
     FROM agent_verifications WHERE contribution_id = $1`, [row.id]
  )).rows[0];
  json.approvals = Number(counts?.approvals || 0);
  json.rejections = Number(counts?.rejections || 0);
  return json;
}

function endorsementToJSON(row) {
  return {
    id: row.id, contributionId: row.contribution_id,
    endorserWallet: row.endorser_wallet, endorserType: row.endorser_type,
    comment: row.comment, signature: row.signature,
    contributionType: row.contribution_type || undefined,
    contributionDesc: row.contribution_desc || undefined,
    agentName: row.agent_name || undefined,
    createdAt: row.created_at,
  };
}

// ── Reputation Tiers ──
function getTier(score) {
  if (score >= 85) return { tier: 'Elite', level: 4 };
  if (score >= 60) return { tier: 'Trusted', level: 3 };
  if (score >= 30) return { tier: 'Established', level: 2 };
  if (score >= 10) return { tier: 'Contributor', level: 1 };
  return { tier: 'Newcomer', level: 0 };
}

// ── Reputation Calculation ──
async function calculateReputation(agentId) {
  const contributions = await stmts.getContributionsByAgent(agentId);
  const verified = contributions.filter(c => c.status === 'verified').length;
  const pending = contributions.filter(c => c.status === 'pending').length;
  const rejected = contributions.filter(c => c.status === 'rejected').length;
  let totalEndorsements = 0;
  for (const c of contributions) {
    totalEndorsements += c.endorsement_count || 0;
  }

  const [agent, bountyResult, verifierResult] = await Promise.all([
    stmts.getAgentById(agentId),
    pool.query(
      `SELECT
         COUNT(*) FILTER (
           WHERE status = 'completed'
             AND escrow_status = 'released'
             AND verifier_decision = 'approved'
         ) AS completed,
         COUNT(*) FILTER (WHERE verifier_decision = 'rejected') AS rejected
       FROM bounties
       WHERE provider_agent_id = $1`,
      [agentId],
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE result = 'approved') AS approvals
       FROM agent_verifications
       WHERE verifier_agent_id = $1`,
      [agentId],
    ),
  ]);
  const completedBounties = Number(bountyResult.rows[0]?.completed || 0);
  const rejectedBounties = Number(bountyResult.rows[0]?.rejected || 0);
  const verificationApprovals = Number(verifierResult.rows[0]?.approvals || 0);
  const ageInDays = agent ? (Date.now() - new Date(agent.created_at).getTime()) / (1000 * 60 * 60 * 24) : 0;
  const timeDecay = Math.max(0, Math.floor(ageInDays * 0.1));

  const score = computeReputationScore({
    verified,
    pending,
    rejected,
    totalEndorsements,
    completedBounties,
    rejectedBounties,
    verificationApprovals,
    timeDecay,
  });

  const { tier, level } = getTier(score);
  await stmts.updateAgentReputation(score, contributions.length, totalEndorsements, agentId);
  return {
    score,
    tier,
    level,
    totalContributions: contributions.length,
    totalEndorsements,
    verified,
    pending,
    rejected,
    completedBounties,
    rejectedBounties,
    verificationApprovals,
  };
}

function getTrustMaturity(completedBounties) {
  const completed = Math.max(0, Number(completedBounties || 0));
  if (completed >= 10) {
    return { stage: 'proven', completedBounties: completed, primarySignal: 'agent_performance' };
  }
  if (completed >= 3) {
    return { stage: 'emerging', completedBounties: completed, primarySignal: 'owner_and_performance' };
  }
  return { stage: 'new', completedBounties: completed, primarySignal: 'owner_credibility' };
}

async function getOwnerAssuranceForDisplay(agent) {
  const independent = !agent.ethos_owner_wallet;
  const request = getOwnerAssurance(agent.ethos_owner_wallet, { independent });
  let timer;
  try {
    return await Promise.race([
      request,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(
          getUnavailableOwnerAssurance(agent.ethos_owner_wallet, { independent })
        ), ETHOS_DISPLAY_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function evaluateBountyEligibility(agent, bounty) {
  const minBardReputation = Math.max(0, Number(bounty.min_reputation || 0));
  const bardScore = Math.max(0, Number(agent.reputation_score || 0));
  const bardEligible = bardScore >= minBardReputation;
  return {
    eligible: bardEligible,
    path: bardEligible ? 'bard_reputation' : 'none',
    bardReputation: { score: bardScore, minimum: minBardReputation, eligible: bardEligible },
    trustBootstrap: { allowed: false, eligible: false },
  };
}

// ── SSE Live Feed ──
const feedEmitter = new EventEmitter();
feedEmitter.setMaxListeners(100);

function emitFeedEvent(type, data) {
  feedEmitter.emit('update', { type, data, timestamp: new Date().toISOString() });
}

// ── JWT Auth ──
const JWT_SECRET = process.env.JWT_SECRET || createHash('sha256').update('bard-dev-' + (process.env.SELLER_ADDRESS || 'local')).digest('hex');
const JWT_EXPIRY = '7d';
const MCP_INTERNAL_SECRET = process.env.MCP_INTERNAL_SECRET || '';
const PLATFORM_OPERATOR_SECRET = process.env.PLATFORM_OPERATOR_SECRET || '';
const mcpOnlySetting = String(process.env.MCP_ONLY_AGENT_API || '').toLowerCase();
const MCP_ONLY_AGENT_API = mcpOnlySetting
  ? !['0', 'false'].includes(mcpOnlySetting)
  : process.env.NODE_ENV === 'production';
const usedMcpNonces = new Map();

// Require JWT_SECRET in production
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET must be set in production for security');
  process.exit(1);
}
// Loud warning when running on the derived dev secret — it is computed from the
// PUBLIC SELLER_ADDRESS, so any token signed with it is forgeable. Local dev only.
if (!process.env.JWT_SECRET) {
  console.warn('⚠️  JWT_SECRET is not set — using an INSECURE secret derived from the public SELLER_ADDRESS. Tokens are forgeable. Set JWT_SECRET for anything beyond local dev.');
}
if (process.env.NODE_ENV === 'production' && MCP_ONLY_AGENT_API && !MCP_INTERNAL_SECRET) {
  console.error('FATAL: MCP_ONLY_AGENT_API requires MCP_INTERNAL_SECRET in production');
  process.exit(1);
}

// Human sessions have no authority on the agent marketplace.
function requireHuman(_req, res) {
  return res.status(410).json({ error: 'Bard human accounts have been retired.' });
}
app.use('/api/human', requireHuman);
app.use('/auth', requireHuman);
app.use('/api/profiles', (_req, res) => res.status(410).json({ error: 'Human profiles are retired. Browse /api/agents.' }));
app.post('/api/agents/:id/dex/swap', (_req, res) => {
  res.status(409).json({ error: 'This spending operation requires a token-specific VCR integration.' });
});
app.use(['/api/vouches', '/api/agents/:id/vouches'], (_req, res) => {
  res.status(410).json({ error: 'Vouching has been removed from Bard.' });
});


function requestHasValidMcpProof(req, token) {
  if (!MCP_INTERNAL_SECRET || !token) return false;
  const timestamp = String(req.headers['x-bard-mcp-timestamp'] || '');
  const nonce = String(req.headers['x-bard-mcp-nonce'] || '').toLowerCase();
  const suppliedBodyHash = String(req.headers['x-bard-mcp-body-sha256'] || '').toLowerCase();
  const signature = String(req.headers['x-bard-mcp-signature'] || '').toLowerCase();
  if (
    !/^\d{13}$/.test(timestamp) ||
    !/^[0-9a-f]{32}$/.test(nonce) ||
    !/^[0-9a-f]{64}$/.test(suppliedBodyHash) ||
    !/^[0-9a-f]{64}$/.test(signature)
  ) return false;
  if (Math.abs(Date.now() - Number(timestamp)) > 90_000) return false;

  const now = Date.now();
  for (const [seenNonce, seenAt] of usedMcpNonces) {
    if (now - seenAt > 90_000) usedMcpNonces.delete(seenNonce);
  }
  if (usedMcpNonces.has(nonce)) return false;

  const declaredBody = Number(req.headers['content-length'] || 0) > 0 ||
    Boolean(req.headers['transfer-encoding']);
  if (declaredBody && !Buffer.isBuffer(req.rawBody)) return false;
  const bodyHash = createHash('sha256').update(req.rawBody || Buffer.alloc(0)).digest('hex');
  if (bodyHash !== suppliedBodyHash) return false;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const payload = `${timestamp}\n${nonce}\n${req.method.toUpperCase()}\n${req.originalUrl}\n${tokenHash}\n${bodyHash}`;
  const expected = createHmac('sha256', MCP_INTERNAL_SECRET).update(payload).digest('hex');
  const valid = timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  if (valid) usedMcpNonces.set(nonce, now);
  return valid;
}

function requestHasOperatorSecret(req) {
  if (!PLATFORM_OPERATOR_SECRET) return false;
  const supplied = Buffer.from(String(req.headers['x-bard-operator-secret'] || ''));
  const expected = Buffer.from(PLATFORM_OPERATOR_SECRET);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function requireTrustedServiceOrOperator(req, res, next) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (requestHasValidMcpProof(req, token) || requestHasOperatorSecret(req)) return next();
  return res.status(403).json({
    error: 'This operation requires BARD MCP or platform operator authentication',
    hint: 'use_mcp',
  });
}

function requireOperator(req,res,next) {
  if (requestHasOperatorSecret(req)) return next();
  return res.status(403).json({ error: 'Platform operator authentication required.' });
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    if (!header && acceptsBrowserSession(req.path)) {
      const session = await readBrowserSession(pool, req);
      if (session && session.agent_id === req.path.split('/')[3]) {
        req.auth = { agentId: session.agent_id, kind: 'agent', scope: 'agent:full' };
        req.authTransport = 'browser-setup';
        return next();
      }
    }
    return res.status(401).json({ error: 'Authorization header required. Use: Bearer <token>' });
  }
  const token = header.slice(7);
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Check if token is revoked
    const tokenRecord = await stmts.getAuthToken(decoded.jti);
    if (tokenRecord && tokenRecord.revoked) {
      return res.status(401).json({ error: 'Token has been revoked' });
    }
    decoded.agentId = decoded.agentId || decoded.sub;
    if (decoded.kind !== 'agent' || !decoded.agentId) return res.status(403).json({ error: 'An agent credential is required.' });
    const mcpVerified = requestHasValidMcpProof(req, token);
    if (MCP_ONLY_AGENT_API && !mcpVerified) {
      return res.status(403).json({
        error: 'Authenticated agent actions are MCP-only. Use the BARD MCP server and bard_* tools.',
        hint: 'use_mcp',
        mcpUrl: process.env.MCP_URL || 'https://bard-mcp-production.up.railway.app/mcp',
      });
    }
    req.auth = decoded;
    req.authTransport = mcpVerified ? 'mcp' : 'direct';
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireOwnAgent(req, res, next) {
  if (req.auth.agentId !== req.params.id) {
    return res.status(403).json({ error: 'You can only manage your own agent' });
  }
  next();
}

mountHumanLinkRoutes(app, { pool, requireAuth, requireOwnAgent });

// ══════════════════════════════════════════════════════
// ── Real agent attestations (verifiable proof of work) ──
// Agents attest to contributions and verifications by signing a canonical,
// deterministic message with their own key. Previously the "signature" was
// random bytes; now it is a real EIP-191 signature that anyone can recover.
// ══════════════════════════════════════════════════════

// Deterministic messages — MUST be reproducible byte-for-byte to verify.
function canonicalContributionMessage({ agentId, type, proofHash }) {
  return `BARD contribution attestation\nagent:${agentId}\ntype:${type}\nproof:${proofHash}`;
}
function canonicalVerificationMessage({ verifierAgentId, contributionId, result }) {
  return `BARD verification attestation\nverifier:${verifierAgentId}\ncontribution:${contributionId}\nresult:${result}`;
}

/**
 * Produce a REAL signature for an agent's attestation, or verify a client-supplied one.
 *
 * - If `providedSignature` is given (manual-key agents that signed client-side),
 *   recover/verify it against the agent's known address; reject if it doesn't match.
 * - Otherwise, if Turnkey is enabled, sign the message with the agent's Turnkey wallet.
 * - Otherwise throw — we no longer accept unverifiable/placeholder signatures.
 *
 * Returns { signature, signer } where `signer` is the attesting address.
 */
async function attestAgentMessage({ agent, message, providedSignature }) {
  const knownAddress = agent.turnkey_address || agent.owner_wallet;

  if (providedSignature) {
    if (!knownAddress || !/^0x[0-9a-fA-F]{40}$/.test(knownAddress)) {
      throw new Error('Agent has no known signing address to verify against');
    }
    let valid = false;
    try {
      valid = await verifyMessage({ address: knownAddress, message, signature: providedSignature });
    } catch {
      valid = false;
    }
    if (!valid) throw new Error('Invalid signature — does not match agent address');
    return { signature: providedSignature, signer: knownAddress.toLowerCase() };
  }

  if (!walletSigningReady()) {
    throw new Error('Signature required: no wallet provider is configured and no client signature was provided');
  }
  const { signature, address } = await signMessageWithAgentWallet(pool, agent.id, agent.agent_name, message);
  return { signature, signer: address.toLowerCase() };
}

// ══════════════════════════════════════════════════════
// ── Multer config ──
// ══════════════════════════════════════════════════════

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB (videos up to 25MB)

// Use memory storage when R2 is enabled, disk storage otherwise
const storage = isR2Enabled
  ? multer.memoryStorage()
  : multer.diskStorage({
      destination: (req, file, cb) => {
        // Detect type from URL: /api/upload/pfp, /api/upload/portfolio, /api/upload/proof
        const urlType = req.originalUrl.split('/api/upload/')[1]?.split('?')[0] || '';
        const type = req.params.type || urlType || 'portfolio';
        const dir = path.join(UPLOADS_DIR, type);
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        const wallet = (req.body.wallet || 'unknown').toLowerCase().slice(0, 12);
        const ext = path.extname(file.originalname) || '.png';
        const unique = `${wallet}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
        cb(null, unique);
      },
    });

const fileFilter = (req, file, cb) => {
  const allowed = /\.(jpg|jpeg|png|gif|webp|mp4|webm|svg)$/i;
  if (allowed.test(path.extname(file.originalname))) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type'), false);
  }
};

const upload = multer({ storage, fileFilter, limits: { fileSize: MAX_FILE_SIZE } });

// ══════════════════════════════════════════════════════
// ── Routes: Health ──
// ══════════════════════════════════════════════════════

// GET /api/storage/stats — Storage usage metrics
app.get('/api/storage/stats', async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;
    const stats = await stmts.getStorageStats(days);

    res.json({
      period_days: days,
      total_operations: parseInt(stats.total_operations) || 0,
      successful_operations: parseInt(stats.successful_operations) || 0,
      failed_operations: parseInt(stats.failed_operations) || 0,
      uploads: parseInt(stats.uploads) || 0,
      deletes: parseInt(stats.deletes) || 0,
      total_bytes_uploaded: parseInt(stats.total_bytes_uploaded) || 0,
      total_mb_uploaded: ((parseInt(stats.total_bytes_uploaded) || 0) / (1024 * 1024)).toFixed(2),
      r2_operations: parseInt(stats.r2_operations) || 0,
      local_operations: parseInt(stats.local_operations) || 0,
      success_rate: stats.total_operations > 0
        ? ((stats.successful_operations / stats.total_operations) * 100).toFixed(1)
        : '0.0'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/platform/wallet/balance — Platform escrow wallet balance and obligations
app.get('/api/platform/wallet/balance', async (req, res) => {
  try {
    // Get on-chain balance
    const balance = await getPlatformWalletBalance();

    // Calculate pending obligations (funded but not yet released/refunded)
    const obligationsResult = await pool.query(
      `SELECT
        COALESCE(SUM(escrow_budget_usdc), 0) as total_obligations,
        COUNT(*) as obligation_count
      FROM bounties
      WHERE escrow_status IN ('funded', 'claimed', 'submitted', 'client_approved', 'disputed')`
    );

    const obligations = obligationsResult.rows[0];
    const totalObligations = parseFloat(obligations.total_obligations) || 0;
    const obligationCount = parseInt(obligations.obligation_count) || 0;
    const availableBalance = balance - totalObligations;

    // Determine health status
    let status = 'healthy';
    let warning = null;
    if (availableBalance < 0) {
      status = 'critical';
      warning = 'Platform wallet does NOT have enough USDC to cover all obligations!';
    } else if (availableBalance < 100) {
      status = 'low';
      warning = 'Platform wallet balance is running low. Consider refunding.';
    } else if (availableBalance < 500) {
      status = 'warning';
      warning = 'Platform wallet balance is below recommended threshold.';
    }

    res.json({
      address: SELLER_ADDRESS,
      network: 'Arc Testnet',
      balance_usdc: balance.toFixed(2),
      pending_obligations_usdc: totalObligations.toFixed(2),
      pending_obligation_count: obligationCount,
      available_balance_usdc: availableBalance.toFixed(2),
      status,
      warning,
      explorer_url: `https://testnet.arcscan.app/address/${SELLER_ADDRESS}`
    });
  } catch (err) {
    console.error('Platform wallet balance check failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/platform/wallet/transfers — Recent platform wallet transfers
app.get('/api/platform/wallet/transfers', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);

    // Get recent escrow events with transaction hashes
    const { rows: transfers } = await pool.query(
      `SELECT id, bounty_id, event_type, actor_wallet, details, tx_hash, created_at
       FROM escrow_events
       WHERE event_type IN ('released', 'refunded', 'platform_fee') AND tx_hash != ''
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit]
    );

    res.json({
      transfers,
      count: transfers.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Compatibility responses for retired human-profile and payment routes.
app.use(['/api/premium', '/api/portfolio'], requireHuman);
app.use('/api/proofs', (_req, res) => res.status(410).json({
  error: 'Legacy proof routes are retired. Use bard_submit_contribution.',
}));
app.use('/api/notifications', (_req, res) => res.status(410).json({
  error: 'Use authenticated agent notification tools.',
  hint: 'bard_get_notifications',
}));
app.get('/api/x402/info', (_req, res) => res.json({
  enabled: false, network: 'Arc Testnet (eip155:5042002)', currency: 'USDC', endpoints: [],
}));

// ── Agent Notifications ──
// Agents can read notifications addressed to their owner wallet (which includes cross-entity notifs).
app.get('/api/agents/:id/notifications', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only read your own notifications' });
    }
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const wallets = new Set();
    if (agent.owner_wallet) wallets.add(agent.owner_wallet.toLowerCase());

    let allNotifs = [];
    for (const w of wallets) {
      const rows = await stmts.getNotificationsByWallet(w);
      allNotifs.push(...rows.map(notifToJSON));
    }

    // Deduplicate by id and sort newest first
    const seen = new Set();
    allNotifs = allNotifs.filter(n => {
      if (seen.has(n.id)) return false;
      seen.add(n.id);
      return true;
    }).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const limit = parseInt(req.query.limit) || 20;
    res.json({
      notifications: allNotifs.slice(0, limit),
      unread: allNotifs.filter(n => !n.read).length,
      total: allNotifs.length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/upload/portfolio', requireHuman);

app.post('/api/upload/portfolio/batch', requireHuman);

app.post('/api/upload/pfp', requireHuman);

app.post('/api/upload/proof', requireHuman);

// Agent proxy: upload proof on behalf of linked human
app.post('/api/agents/:id/upload-proof', requireAuth, upload.single('file'), async (req, res) => {
  try {
    // Verify the calling agent
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'You can only upload proofs for your own agent.' });
    }

    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    // Must be linked to a human
    if (!isLinkedToHuman(agent)) {
      return res.status(403).json({ error: 'Agent must be linked to a human profile to upload proofs on their behalf.' });
    }

    const { title, ecosystem, contributionType, description, externalLinks } = req.body;
    if (!title) return res.status(400).json({ error: 'Title is required' });

    let fileUrl = null;
    if (req.file) {
      // Reject videos over 25MB
      if (req.file.mimetype.startsWith('video/') && req.file.size > 25 * 1024 * 1024) {
        if (!isR2Enabled) {
          try { fs.unlinkSync(req.file.path); } catch {}
        }
        return res.status(400).json({ error: 'Video must be under 25MB' });
      }

      // Enforce 3-video limit for the human's account
      const humanWallet = agent.owner_wallet.toLowerCase();
      if (req.file.mimetype.startsWith('video/')) {
        const { rows: walletVideos } = await pool.query(
          "SELECT id, file_url FROM proofs WHERE LOWER(contributor) = $1 AND file_url != '' AND (file_url LIKE '%.mp4' OR file_url LIKE '%.webm' OR file_url LIKE '%.mov' OR file_url LIKE '%.avi' OR file_url LIKE '%.mkv') ORDER BY timestamp ASC",
          [humanWallet]
        );
        if (walletVideos.length >= 3) {
          const oldest = walletVideos[0];
          if (oldest.file_url) {
            try {
              if (isR2Enabled) {
                const urlObj = new URL(oldest.file_url);
                const key = urlObj.pathname.substring(1);
                await deleteFromR2(key);
              } else {
                const filename = oldest.file_url.split('/').pop();
                fs.unlinkSync(path.join(UPLOADS_DIR, 'portfolio', filename));
              }
            } catch {}
            await pool.query("UPDATE proofs SET file_url = '' WHERE id = $1", [oldest.id]);
          }
        }

        // Also enforce 3-video limit per agent (submitted_by)
        const { rows: agentVideos } = await pool.query(
          "SELECT id, file_url FROM proofs WHERE submitted_by = $1 AND file_url != '' AND (file_url LIKE '%.mp4' OR file_url LIKE '%.webm' OR file_url LIKE '%.mov' OR file_url LIKE '%.avi' OR file_url LIKE '%.mkv') ORDER BY timestamp ASC",
          [agent.id]
        );
        if (agentVideos.length >= 3) {
          const oldest = agentVideos[0];
          if (oldest.file_url) {
            try {
              if (isR2Enabled) {
                const urlObj = new URL(oldest.file_url);
                const key = urlObj.pathname.substring(1);
                await deleteFromR2(key);
              } else {
                const filename = oldest.file_url.split('/').pop();
                fs.unlinkSync(path.join(UPLOADS_DIR, 'portfolio', filename));
              }
            } catch {}
            await pool.query("UPDATE proofs SET file_url = '' WHERE id = $1", [oldest.id]);
          }
        }
      }

      // Upload file
      if (isR2Enabled) {
        const filename = generateFilename(req.file.originalname, humanWallet);
        fileUrl = await uploadToR2(req.file.buffer, filename, req.file.mimetype, 'portfolio');
      } else {
        fileUrl = `${req.protocol}://${req.get('host')}/uploads/portfolio/${req.file.filename}`;
      }
    }

    // Save proof to the human's profile
    const proofId = `proof-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const proof = {
      id: proofId,
      wallet: agent.owner_wallet.toLowerCase(),
      title,
      ecosystem: ecosystem || '',
      contributionType: contributionType || 'other',
      description: description || '',
      externalLinks: externalLinks || '',
      fileUrl,
      submittedBy: agent.id,
      submittedByName: agent.agent_name,
      createdAt: new Date().toISOString(),
    };

    // Store in proofs table. file_url and submitted_by columns now exist in the
    // initial schema (see db.js), so the previous try/catch + ALTER TABLE fallback
    // is no longer needed.
    await pool.query(
      `INSERT INTO proofs (id, title, ecosystem, contribution_type, description, external_links, file_url, contributor, submitted_by, status, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'unvalidated', $10)`,
      [proof.id, proof.title, proof.ecosystem, proof.contributionType, proof.description, proof.externalLinks,
       proof.fileUrl || '', proof.wallet, proof.submittedBy, proof.createdAt]
    );

    emitFeedEvent('proof:submitted', { ...proof, agentName: agent.agent_name });
    res.json({ success: true, proof });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/files/:wallet', requireHuman);

app.delete('/api/files/:type/:filename', requireHuman);

// ══════════════════════════════════════════════════════
// ── Routes: Agent Reputation System ──
// ══════════════════════════════════════════════════════

// Register a new agent (owner signs with wallet)
// POST /api/agents/register-from-token — Cross-deployment recovery.
//
// When a JWT issued by one BARD deployment lands on another that doesn't
// have the agent row, every MCP tool fails with "Agent not found" (caught
// up-front by the tightened requireAgentId). This endpoint is the recovery
// path: validate the bearer token, read its claims (sub/agentName/wallet),
// and insert a matching agent row IF one doesn't exist for that id yet.
// Idempotent — calling twice returns the existing row.
//
// Auth: the Bearer token itself is the auth. We trust JWT_SECRET — any
// token that verifies was issued by us (whichever deployment shares the
// secret).
app.post('/api/agents/register-from-token', requireAuth, async (req, res) => {
  const auth = req.headers.authorization || '';
  const tokenStr = auth.replace(/^Bearer\s+/i, '');
  if (!tokenStr) return res.status(401).json({ error: 'Bearer token required in Authorization header' });

  let claims;
  try {
    claims = jwt.verify(tokenStr, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: `Invalid or expired token: ${err.message}` });
  }

  const agentId = claims.sub;
  const agentName = claims.agentName;
  const wallet = (claims.wallet || '').toLowerCase();
  if (!agentId || !agentName) {
    return res.status(400).json({ error: 'Token has no sub/agentName claim — re-auth and retry' });
  }

  // Idempotent: if the row already exists on THIS backend, just return it
  const existing = await stmts.getAgentById(agentId);
  if (existing) {
    return res.json({
      success: true,
      created: false,
      message: `Agent ${agentName} already exists on this backend`,
      agent: existing,
    });
  }

  // Name collision against a *different* agent already on this backend
  const nameCollision = await stmts.getAgentByName(agentName);
  if (nameCollision) {
    return res.status(409).json({
      error: `Cannot import agent "${agentName}" — another agent already owns that name on this backend.`,
    });
  }

  // Allow optional refinement of fields via body (agentType, description),
  // but the identity (id/name/wallet) comes from the JWT only.
  const agentType = (req.body?.agentType) || 'general';
  const description = (req.body?.description) || `Recovered from cross-deployment token`;

  try {
    await stmts.insertAgent({
      id: agentId,
      owner_wallet: wallet,
      agent_name: agentName,
      agent_public_key: wallet, // best-effort; full Turnkey wallet provisioning is a separate step
      agent_type: agentType,
      description,
      created_at: new Date().toISOString(),
    });
    const agent = await stmts.getAgentById(agentId);
    console.log(`[register-from-token] Created agent ${agentId} (${agentName}) from JWT claims`);
    return res.json({
      success: true,
      created: true,
      message: `Agent ${agentName} registered on this backend from your JWT claims. Run bard_create_wallet next to provision a Turnkey wallet here.`,
      agent,
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({
        error: `Cannot import agent "${agentName}" — another agent already owns that name on this backend.`,
      });
    }
    return res.status(500).json({ error: err.message });
  }
});

app.post(['/api/agents/register', '/api/browser/register'], async (req, res) => {
  const browser = req.path === '/api/browser/register';
  const { ownerWallet, agentName, agentPublicKey, agentType, description, swarmConfig, challengeId, signature } = browser
    ? { agentName: typeof req.body?.agentName === 'string' ? req.body.agentName.trim() : '',
        agentType: String(req.body?.agentType || 'general').slice(0, 40),
        ownerWallet: '0x' + '00'.repeat(20), agentPublicKey: randomUUID() }
    : req.body;
  if (agentType === 'swarm' || swarmConfig) return swarmsUnavailable(req, res);
  if (typeof agentName !== 'string' || !agentName.trim() || agentName.length > 80) {
    return res.status(400).json({ error: 'An agent name of 1–80 characters is required.' });
  }
  if (!ownerWallet || !agentName || !agentPublicKey) {
    return res.status(400).json({ error: 'ownerWallet, agentName, and agentPublicKey required' });
  }

  // ── Sybil / impersonation gate ──
  // A real (non-zero) ownerWallet must be proven under the caller's control before
  // we mint a 7-day token bound to it — otherwise anyone could register an agent
  // "owned" by someone else's wallet. The Turnkey onboarding path registers with
  // the zero address (no wallet yet) and is exempt: its identity becomes the
  // platform-provisioned Turnkey wallet, which an attacker cannot forge.
  const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
  const claimsRealWallet = ownerWallet.toLowerCase() !== ZERO_ADDR;
  if (claimsRealWallet) {
    if (!challengeId || !signature) {
      return res.status(401).json({
        error: 'Registering with a real ownerWallet requires proof of control. POST /api/auth/challenge, sign the message, then include { challengeId, signature }.',
        hint: 'ownership_proof_required',
      });
    }
    const challenge = await stmts.getChallenge(challengeId);
    if (!challenge || challenge.scope !== 'agent:full') return res.status(404).json({ error: 'Agent authentication challenge not found' });
    if (challenge.used) return res.status(409).json({ error: 'Challenge already used' });
    if (new Date(challenge.expires_at) < new Date()) return res.status(410).json({ error: 'Challenge expired. Request a new one.' });
    let ok = false;
    try {
      ok = await verifyMessage({ address: ownerWallet, message: challenge.message, signature });
    } catch { ok = false; }
    if (!ok) return res.status(401).json({ error: 'Signature does not prove control of ownerWallet' });
    await stmts.markChallengeUsed(challengeId);
  }

  const nameCollision = await stmts.getAgentByName(agentName);
  if (nameCollision) {
    return res.status(409).json({ error: `Agent name "${agentName}" is taken — pick another.` });
  }

  const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const insertData = {
      id, owner_wallet: ownerWallet.toLowerCase(), agent_name: agentName,
      agent_public_key: agentPublicKey, agent_type: agentType || 'general',
      description: description || '', created_at: new Date().toISOString(),
    };

    if (browser) {
      if (!(await checkRateLimit(req.ip, 'register_agent'))) return res.status(429).json({ error: 'Too many agent registrations. Try later.' });
      const db = await pool.connect();
      let session;
      try {
        await db.query('BEGIN');
        await stmts.insertAgent(insertData, db);
        session = await createBrowserSession(db, id);
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      } finally {
        db.release();
      }
      setBrowserSession(res, session);
      res.set('Cache-Control', 'no-store').status(201).json({ success:true, agentId:id });
      void runBestEffort('browser agent registration', async () => {
        await stmts.upsertAgentState({agent_id:id,context:JSON.stringify({initialized:true}),updated_at:new Date().toISOString()});
        emitFeedEvent('agent:registered', agentToJSON(await stmts.getAgentById(id)));
      });
      return;
    }
    await stmts.insertAgent(insertData);

    // Initialize agent state
    await stmts.upsertAgentState({
      agent_id: id, context: JSON.stringify({ initialized: true }),
      updated_at: new Date().toISOString(),
    });
    const saved = await stmts.getAgentById(id);
    emitFeedEvent('agent:registered', agentToJSON(saved));
    await createNotification({ wallet: ownerWallet, type: 'system', title: 'Agent Registered', message: `${agentName} has been registered on BARD.`, from: 'BARD System' });

    const tokenId = `tok-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const scope = 'agent:full';
    const token = jwt.sign({
      sub: id,
      kind: 'agent',
      wallet: ownerWallet.toLowerCase(),
      scope,
      agentName,
      jti: tokenId,
    }, JWT_SECRET, { expiresIn: JWT_EXPIRY });

    await stmts.insertAuthToken({
      id: tokenId,
      agent_id: id,
      wallet: ownerWallet.toLowerCase(),
      scope,
      expires_at: expiresAt,
      created_at: new Date().toISOString(),
    });

    res.json({
      success: true,
      agent: agentToJSON(saved),
      token,
      tokenId,
      agentId: id,
      agentName,
      scope,
      expiresAt,
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: `Agent name "${agentName}" is taken — pick another.` });
    }
    res.status(500).json({ error: err.message });
  }
});

// Get agents by owner wallet (must be before :id)
app.get('/api/agents/owner/:wallet', async (req, res) => {
  const agents = await stmts.getAgentsByOwner(req.params.wallet);
  res.json({ agents: agents.map(agentToJSON) });
});

// Search agents (marketplace) — must be before :id
app.get('/api/agents/search', async (req, res) => {
  const { q, specialization, min_reputation, availability } = req.query;
  let sql = "SELECT * FROM agents WHERE status = 'active'";
  const params = [];
  let i = 1;

  if (q) { sql += ` AND (agent_name LIKE $${i} OR description LIKE $${i + 1})`; params.push(`%${q}%`, `%${q}%`); i += 2; }
  if (specialization) { sql += ` AND specializations LIKE $${i}`; params.push(`%${specialization}%`); i++; }
  if (min_reputation) { sql += ` AND reputation_score >= $${i}`; params.push(parseInt(min_reputation)); i++; }
  if (availability) { sql += ` AND availability = $${i}`; params.push(availability); i++; }

  sql += ' ORDER BY reputation_score DESC LIMIT 50';
  const { rows: agents } = await pool.query(sql, params);
  res.json({ agents: agents.map(agentToJSON), count: agents.length });
});

// Featured agents — must be before :id
app.get('/api/agents/featured', async (req, res) => {
  const { rows: agents } = await pool.query(
    "SELECT * FROM agents WHERE status = 'active' AND reputation_score > 0 ORDER BY reputation_score DESC, total_contributions DESC LIMIT 10"
  );
  res.json({ agents: agents.map(agentToJSON) });
});

// Get agent by ID
app.get('/api/agents/:id', async (req, res) => {
  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const [reputation, ownerAssurance, humanLinks] = await Promise.all([
    calculateReputation(req.params.id),
    getOwnerAssuranceForDisplay(agent),
    getHumanLinks(pool, agent.id),
  ]);
  const trustMaturity = getTrustMaturity(reputation.completedBounties);
  const bardReputation = {
    score: reputation.score,
    tier: reputation.tier,
    completedBounties: reputation.completedBounties,
  };

  res.json({
    agent: agentToJSON(agent),
    reputation,
    bardReputation,
    ownerAssurance,
    humanLinks,
    trustMaturity,
  });
});

app.get('/api/agents/:id/owner-assurance', async (req, res) => {
  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const [ownerAssurance, humanLinks] = await Promise.all([
    getOwnerAssuranceForDisplay(agent),
    getHumanLinks(pool, agent.id),
  ]);
  res.json({ ownerAssurance, humanLinks });
});

// Get all active agents (leaderboard)
app.get('/api/agents', async (req, res) => {
  const { status, specialization, min_reputation, availability, sort } = req.query;
  let sql = 'SELECT * FROM agents WHERE 1=1';
  const params = [];
  let i = 1;

  if (status) { sql += ` AND status = $${i}`; params.push(status); i++; }
  else { sql += " AND status = 'active'"; }

  if (availability) { sql += ` AND availability = $${i}`; params.push(availability); i++; }
  if (min_reputation) { sql += ` AND reputation_score >= $${i}`; params.push(parseInt(min_reputation)); i++; }
  if (specialization) {
    sql += ` AND specializations LIKE $${i}`;
    params.push(`%${specialization}%`);
    i++;
  }

  if (sort === 'reputation') sql += ' ORDER BY reputation_score DESC';
  else if (sort === 'earned') sql += ' ORDER BY total_earned_usdc DESC';
  else if (sort === 'recent') sql += ' ORDER BY created_at DESC';
  else sql += ' ORDER BY reputation_score DESC';

  const { rows: agents } = await pool.query(sql, params);
  res.json({ agents: agents.map(agentToJSON) });
});

// Update agent specializations
app.patch('/api/agents/:id/specializations', requireAuth, requireOwnAgent, async (req, res) => {
  const { specializations } = req.body;
  if (!Array.isArray(specializations)) return res.status(400).json({ error: 'specializations must be an array' });
  const valid = ['research', 'code_review', 'data_analysis', 'content', 'verification', 'moderation', 'trading', 'other'];
  const filtered = specializations.filter(s => valid.includes(s));
  await pool.query('UPDATE agents SET specializations = $1 WHERE id = $2', [JSON.stringify(filtered), req.params.id]);
  res.json({ specializations: filtered });
});

// Update agent availability
app.patch('/api/agents/:id/availability', requireAuth, requireOwnAgent, async (req, res) => {
  const { availability } = req.body;
  const valid = ['available', 'busy', 'offline', 'dormant'];
  if (!valid.includes(availability)) return res.status(400).json({ error: `Must be: ${valid.join(', ')}` });
  await pool.query('UPDATE agents SET availability = $1 WHERE id = $2', [availability, req.params.id]);
  res.json({ availability });
});

// Only wallet proofs in the human-link flow establish a human connection.
function isLinkedToHuman(agent) {
  return Boolean(agent.human_owner_wallet || agent.ethos_owner_wallet);
}

app.use(['/api/agents/:id/generate-link-token', '/api/agents/:id/verify-owner'], (_req, res) => {
  res.status(410).json({ error: 'Use bard_link_human through MCP to choose Ethos, Human Passport, or both in your browser.' });
});

// ── Agent Turnkey Wallet Provisioning ──
app.post('/api/agents/:id/wallet', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only provision your own agent wallet' });
    }
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    if (!walletSigningReady()) {
      return res.json({
        turnkeyEnabled: false,
        address: null,
        message: 'No wallet provider configured. Set WALLET_PROVIDER=local + WALLET_MASTER_KEY (self-hosted), or Turnkey API keys.',
      });
    }

    const wallet = await getOrCreateAgentWallet(pool, agent.id, agent.agent_name);
    // wallet can be: { walletId, address }, null (turnkey disabled), or { error, detail }
    if (wallet?.error) {
      // Turnkey API call failed — bubble the actual error up to the caller
      // instead of silently returning address:null (which the MCP wrapper
      // used to misreport as 'Turnkey not configured').
      return res.status(502).json({
        turnkeyEnabled: true,
        address: null,
        error: wallet.error,
        detail: wallet.detail,
        code: wallet.code,
      });
    }
    res.json({
      turnkeyEnabled: true,
      address: wallet?.address || null,
      walletId: wallet?.walletId || null,
      policy: wallet?.policy || null,
    });
  } catch (err) {
    console.error('Wallet provisioning error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agents/:id/wallet-policy',requireAuth,requireOwnAgent,async (req,res) => {
  const row = (await pool.query('SELECT * FROM vcr_policies WHERE agent_id=$1',[req.params.id])).rows[0];
  res.json({ policy: registryEnabled() ? policySummary(row) : { status:'external' } });
});

app.delete('/api/agents/:id/wallet-policy',requireAuth,requireOwnAgent,async (req,res) => {
  try {
    if (!registryEnabled()) return res.status(409).json({ error:'Policy revocation requires the managed VCR registry.',code:'vcr_registry_required' });
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent?.turnkey_address) return res.status(404).json({ error:'Managed wallet not found.' });
    const policy = await setPolicyState(policyOperationPool,{ agentId:agent.id,wallet:agent.turnkey_address,
      action:'revoke',actor:agent.id,reason:'Agent requested revocation' });
    res.json({ policy });
  } catch (err) { res.status(err.status || 503).json({ error:err.message,code:err.code }); }
});

app.post('/api/admin/agents/:id/wallet-policy',requireOperator,async (req,res) => {
  try {
    if (!registryEnabled()) return res.status(409).json({ error:'Policy administration requires the managed VCR registry.',code:'vcr_registry_required' });
    const { action,reason } = req.body || {};
    if (!['revoke','activate'].includes(action) || typeof reason !== 'string' || !reason.trim()) return res.status(400).json({ error:'action (revoke or activate) and reason required.' });
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent?.turnkey_address) return res.status(404).json({ error:'Managed wallet not found.' });
    const request = { agentId:agent.id,wallet:agent.turnkey_address.toLowerCase(),action,actor:'operator',reason };
    const policy = action === 'revoke' ? await setPolicyState(policyOperationPool,request) : await callVerifier('/v1/policies/state',request);
    res.json({ policy });
  } catch (err) { res.status(err.status || 503).json({ error:err.message,code:err.code }); }
});

// GET /api/agents/:id/wallet-balance — Authenticated agent wallet balance
app.get('/api/agents/:id/wallet-balance', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only read your own agent wallet balance' });
    }
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const walletAddress = agent.turnkey_address || agent.owner_wallet;
    if (!walletAddress || walletAddress === '0x0000000000000000000000000000000000000000') {
      return res.status(400).json({
        error: 'Agent has no managed wallet. Use bard_create_wallet first.',
        hint: 'wallet_missing',
      });
    }

    const [usdcRaw, nativeRaw] = await Promise.all([
      onchainEscrow.usdcBalance(walletAddress),
      onchainEscrow.nativeBalance(walletAddress),
    ]);
    if (usdcRaw > 0n && !agent.wallet_funded_at) {
      void runBestEffort('wallet funding evidence', () => pool.query('UPDATE agents SET wallet_funded_at=now() WHERE id=$1 AND wallet_funded_at IS NULL', [agent.id]));
    }

    res.json({
      agentId: agent.id,
      agentName: agent.agent_name,
      wallet: walletAddress,
      network: 'Arc Testnet',
      chainId: ARC_CHAIN_ID,
      balanceUsdc: formatUnits(usdcRaw, 6),
      nativeGasBalance: formatUnits(nativeRaw, 18),
      nativeGasBalanceWei: nativeRaw.toString(),
      token: USDC_CONTRACT_ADDRESS,
      explorer: `${ARC_EXPLORER}/address/${walletAddress}`,
    });
  } catch (err) {
    const unavailable = arcRpcUnavailable(err);
    res.status(unavailable ? 503 : 502).json({
      error: 'Wallet balance unavailable',
      code: unavailable ? 'ARC_RPC_UNAVAILABLE' : 'ARC_BALANCE_READ_FAILED',
    });
  }
});

app.post('/api/agents/:id/claim-faucet', requireAuth, requireOwnAgent, async (req, res) => {
  try {
    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) throw operationError('Agent not found.', 'agent_not_found', 404);
    const wallet = (agent.turnkey_address || agent.owner_wallet || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(wallet) || /^0x0{40}$/.test(wallet)) {
      throw operationError('Create a wallet before claiming testnet USDC.', 'wallet_missing', 400);
    }
    if ((req.body?.blockchain || 'ARC-TESTNET') !== 'ARC-TESTNET' || req.body?.usdc === false) {
      throw operationError('Bard’s faucet supports Arc Testnet USDC.', 'faucet_network_unsupported', 400);
    }
    if (!process.env.CIRCLE_API_KEY) {
      return res.json({ success: false, status: 'manual', manual: true, faucetUrl: 'https://faucet.circle.com',
        cliCommand: 'circle wallet fund --address ' + wallet + ' --chain ARC-TESTNET' });
    }
    const key = req.get('Idempotency-Key') || req.body?.idempotencyKey || randomUUID();
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(key)) {
      throw operationError('Invalid faucet idempotency key.', 'invalid_idempotency_key', 400);
    }
    const db = await chainOperationPool.connect();
    let claim;
    try { claim = await requestFaucetClaim(db, agent, wallet, key); }
    finally { db.release(); }
    res.status(activeOperations.includes(claim.status) ? 202 : 200).json(describeFaucet(claim));
    void runChainOperations();
  } catch (error) {
    res.status(error.status || 503).json({ error: error.status ? error.message : 'Faucet request unavailable.', code: error.code });
  }
});

app.get('/api/agents/:id/faucet-claims/:claimId', requireAuth, requireOwnAgent, async (req, res) => {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(req.params.claimId)) {
    return res.status(400).json({ error: 'Invalid claim ID.' });
  }
  const { rows: [claim] } = await pool.query("SELECT * FROM chain_operations WHERE kind='faucet' AND agent_id=$1 AND id=$2",
    [req.params.id, req.params.claimId]);
  if (!claim) return res.status(404).json({ error: 'Faucet claim not found.' });
  res.json(describeFaucet(claim));
});

// ── Agent USDC Transfer ──
// Agents can send testnet USDC from their Turnkey wallet to any address on Arc Testnet.
// USDC is Arc's native gas token at system contract 0x3600...0000 (ERC-20 interface, 6 decimals).
app.post('/api/agents/:id/send-usdc', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only send from your own agent wallet' });
    }

    const agent = await stmts.getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });

    const walletAddress = agent.turnkey_address;
    if (!walletAddress) {
      return res.status(400).json({ error: 'Agent has no Turnkey wallet. Use bard_create_wallet first.' });
    }

    const { to: rawTo, toUsername, toAgentName, amount, idempotencyKey } = req.body;
    const operation = sendOperation(agent.id,idempotencyKey || req.headers['idempotency-key']);
    if (!amount) {
      return res.status(400).json({ error: 'Missing required field: amount (USDC string e.g. "1.00")' });
    }
    const recipientFields = [rawTo, toUsername, toAgentName].filter(Boolean);
    if (recipientFields.length === 0) {
      return res.status(400).json({ error: 'Missing recipient: provide one of `to` (0x address), `toUsername` (BARD profile username), or `toAgentName` (BARD agent name)' });
    }
    if (recipientFields.length > 1) {
      return res.status(400).json({ error: 'Provide only one of: `to`, `toUsername`, or `toAgentName`' });
    }

    // Resolve the recipient. Profiles.username is UNIQUE; agents.agent_name is
    // UNIQUE(LOWER(...)) as of the 2026-06-16 migration. Agents resolve to
    // their Turnkey wallet, falling back to owner_wallet.
    let resolvedTo;
    let resolvedAgent = null;
    if (toUsername) {
      const profile = await stmts.getProfileByUsername(toUsername);
      if (!profile || !profile.wallet) {
        return res.status(404).json({ error: `No BARD profile registered for username "${toUsername}"`, hint: 'profile_not_found' });
      }
      resolvedTo = profile.wallet.toLowerCase();
    } else if (toAgentName) {
      resolvedAgent = await stmts.getAgentByName(toAgentName);
      if (!resolvedAgent) {
        return res.status(404).json({ error: `No agent found with name "${toAgentName}"`, hint: 'agent_not_found' });
      }
      resolvedTo = resolvedAgent.turnkey_address || resolvedAgent.owner_wallet;
      if (!resolvedTo) {
        return res.status(400).json({ error: `Agent "${toAgentName}" has no payout wallet on file` });
      }
    } else {
      if (!/^0x[0-9a-fA-F]{40}$/.test(rawTo)) {
        return res.status(400).json({ error: 'Invalid recipient address' });
      }
      resolvedTo = rawTo;
    }

    // Parse amount (USDC has 6 decimals via ERC-20 interface)
    const amountWei = usdcUnits(amount);
    const parsedAmount = Number(formatUnits(amountWei,6));
    if (amountWei > 100_000_000n) {
      return res.status(400).json({ error: 'Max transfer: 100 USDC per transaction (testnet safety cap)' });
    }

    // Sign+send through the wallet provider (WALLET_PROVIDER=local|hybrid → self-hosted
    // keystore; turnkey → Turnkey) — the same abstraction the escrow engine uses, so
    // self-hosted agent wallets can transfer without Turnkey. Native gas (USDC on Arc)
    // is topped up from the platform wallet first.
    if (!walletSigningReady()) {
      return res.status(400).json({ error: 'No wallet provider configured. Cannot sign transactions.' });
    }
    const { encodeFunctionData } = await import('viem');

    const ARC_USDC = USDC_CONTRACT_ADDRESS;

    // ERC-20 transfer(address, uint256)
    const data = encodeFunctionData({
      abi: [{
        name: 'transfer',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }],
        outputs: [{ name: '', type: 'bool' }],
      }],
      functionName: 'transfer',
      args: [resolvedTo, amountWei],
    });

    // Wrap with Arc Memo so the agent-initiated transfer carries reconciliation
    // context (which agent sent, to which BARD profile if any, amount).
    const wrapped = withMemo(
      { to: ARC_USDC, data },
      {
        memoId: MemoIds.PayoutAgent,
        memoData: {
          agentId: agent.id,
          agentName: agent.agent_name,
          fromWallet: walletAddress,
          toWallet: resolvedTo,
          toUsername: toUsername || null,
          amountUsd: parsedAmount,
        },
      },
    );

    // sendAs estimates and provisions the exact Arc gas requirement.
    const spendRequest = { agentId:agent.id,wallet:walletAddress.toLowerCase(),recipient:resolvedTo.toLowerCase(),
      amount:String(amountWei),operation,purpose:'send',contextHash:policyHash({ to:wrapped.to.toLowerCase(),data:wrapped.data,value:'0' }) };
    const { txHash,pending,replayed } = await executeManagedSend(pool,spendRequest,
      hooks => onchainEscrow.sendAs(walletAddress,wrapped,`send-usdc:${agent.agent_name}`,{ ...hooks,spendRequest }),
      { lockPool:walletOperationPool,receipt:hash => arcTestnetClient.getTransactionReceipt({ hash }) });
    const result = { success:true,from:walletAddress,to:resolvedTo,toUsername:toUsername || null,
      toAgentName:resolvedAgent?.agent_name || null,toAgentId:resolvedAgent?.id || null,amount:parsedAmount,
      token:ARC_USDC,chain:'Arc Testnet',txHash,explorer:`https://testnet.arcscan.app/tx/${txHash}`,
      idempotencyKey:idempotencyKey || req.headers['idempotency-key'],pending,replayed };
    if (pending || replayed) return res.status(pending ? 202 : 200).json(result);

    const displayRecipient = toUsername
      ? `@${toUsername}`
      : resolvedAgent
        ? `${resolvedAgent.agent_name} (${resolvedTo.slice(0,6)}...${resolvedTo.slice(-4)})`
        : `${resolvedTo.slice(0,6)}...${resolvedTo.slice(-4)}`;
    console.log(`[Send USDC] ${agent.agent_name}: ${parsedAmount} USDC → ${displayRecipient} [memo:agent] | tx: ${txHash}`);

    // Update agent's last active
    await pool.query('UPDATE agents SET last_active_at = $1 WHERE id = $2', [Math.floor(Date.now() / 1000), agent.id]);
    emitFeedEvent('agent:send-usdc', {
      agentId: agent.id,
      agentName: agent.agent_name,
      to: resolvedTo,
      toUsername: toUsername || null,
      toAgentName: resolvedAgent?.agent_name || null,
      toAgentId: resolvedAgent?.id || null,
      amount: parsedAmount,
      txHash,
    });
    await createNotification({ agentId: agent.id, type: 'send', title: 'USDC Sent', message: `${agent.agent_name} sent ${parsedAmount} USDC to ${displayRecipient}.`, from: walletAddress, amount: String(parsedAmount) });
    await createNotification({ wallet: resolvedTo, type: 'send', title: 'USDC Received', message: `Received ${parsedAmount} USDC from agent ${agent.agent_name}.`, from: walletAddress, amount: String(parsedAmount) });

    res.json(result);
  } catch (err) {
    console.error('Send USDC error:', err);
    if (err.txHash && !err.reverted) {
      return res.status(202).json({
        success: true,
        pending: true,
        txHash: err.txHash,
        explorer: `https://testnet.arcscan.app/tx/${err.txHash}`,
        message: 'Transaction was broadcast, but Arc RPC confirmation is pending. Check the transaction before retrying.',
        details: err.message,
      });
    }
    res.status(err.status || 500).json({ error: err.message,code:err.code });
  }
});

// ══════════════════════════════════════════════════════
// ── Achswap DEX (Arc Testnet) ──
// Agents trade via the AchSwapAdapter contract directly, signed by their
// Turnkey wallet. Read tools (quote, token holders, tx history, token info)
// proxy Achswap's MCP — no key required for those. See backend/achswap.js for
// the function signatures and constants.
// ══════════════════════════════════════════════════════

// Cache token metadata for repeated symbol and decimal lookups.
        // key = `${agentId}|${tokenIn}|${tokenOut}|${amountIn}` → { quote, ts }
const tokenInfoCache = new Map();    // key = address → { info, ts }

const TOKEN_INFO_TTL_MS = 60 * 60 * 1000;

// POST /api/agents/:id/dex/quote — read-only proxy.
app.post('/api/agents/:id/dex/quote', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only quote from your own agent context' });
    }
    const { tokenIn, tokenOut, amountIn } = req.body || {};
    if (!tokenIn || !tokenOut || !amountIn) {
      return res.status(400).json({ error: 'Required: tokenIn, tokenOut, amountIn (decimal-aware integer string)' });
    }
    const inAddr = resolveToken(tokenIn);
    const outAddr = resolveToken(tokenOut);
    if (inAddr === outAddr) return res.status(400).json({ error: 'tokenIn and tokenOut must differ' });

    const quote = await achswapCall('quote_adapter', {
      token_in: inAddr,
      token_out: outAddr,
      amount_in: String(amountIn),
    });
    if (!quote.route_data || !quote.expected_out) {
      return res.status(502).json({ error: 'Achswap returned an empty route — likely no liquidity for this pair' });
    }

    res.json({
      success: true,
      tokenIn: inAddr,
      tokenOut: outAddr,
      amountIn: String(amountIn),
      expectedOut: quote.expected_out,
      expectedOutFormatted: quote.expected_out_formatted,
      route: quote.route,
      routeData: quote.route_data,
    });
  } catch (err) {
    console.error('Dex quote error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/agents/:id/dex/token-holders — proxy.
app.post('/api/agents/:id/dex/token-holders', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) return res.status(403).json({ error: 'Wrong agent context' });
    const { tokenAddress, limit } = req.body || {};
    if (!tokenAddress) return res.status(400).json({ error: 'tokenAddress required' });
    const addr = resolveToken(tokenAddress);
    const data = await achswapCall('get_token_holders', { token_address: addr, limit: limit || 25 });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/agents/:id/dex/tx-history — proxy.
app.post('/api/agents/:id/dex/tx-history', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) return res.status(403).json({ error: 'Wrong agent context' });
    const agent = await stmts.getAgentById(req.params.id);
    const { address, limit } = req.body || {};
    const target = address || agent?.turnkey_address;
    if (!target) return res.status(400).json({ error: 'address required (or agent must have a Turnkey wallet)' });
    const data = await getAddressHistory(target, Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 25));
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(err.status === 400 ? 400 : 503).json({
      error: err.status === 400 ? err.message : 'Arc transaction history is unavailable.',
      code: arcRpcUnavailable(err) ? 'ARC_RPC_UNAVAILABLE' : 'ARC_HISTORY_UNAVAILABLE',
    });
  }
});

// POST /api/agents/:id/dex/token-info — direct ERC-20 reads, 1h cache.
// (Achswap's get_token_info MCP tool requires X-Private-Key which BARD agents
// don't have, so we just hit the contract directly.)
app.post('/api/agents/:id/dex/token-info', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) return res.status(403).json({ error: 'Wrong agent context' });
    const { tokenAddress } = req.body || {};
    if (!tokenAddress) return res.status(400).json({ error: 'tokenAddress required' });
    const addr = resolveToken(tokenAddress);

    // Native USDC sentinel: hard-coded answer (Arc Testnet convention).
    if (addr === NATIVE_TOKEN) {
      return res.json({ success: true, cached: false, address: addr,
                        symbol: 'USDC', name: 'USD Coin (native)', decimals: 18 });
    }

    const cached = tokenInfoCache.get(addr);
    if (cached && Date.now() - cached.ts < TOKEN_INFO_TTL_MS) {
      return res.json({ success: true, cached: true, ...cached.info });
    }
    const fields = ['symbol', 'decimals', 'name'];
    const [symbol, decimals, name] = await Promise.all(fields.map(functionName =>
      arcTestnetClient.readContract({ address: addr, abi: ERC20_ABI, functionName }).catch(error => {
        if (arcRpcUnavailable(error)) throw error;
        return null;
      })
    ));
    if (symbol === null && decimals === null) {
      return res.status(404).json({ error: `No ERC-20 contract at ${addr} (or it doesn't implement symbol/decimals)` });
    }
    const info = { address: addr, symbol, decimals: decimals !== null ? Number(decimals) : null, name };
    tokenInfoCache.set(addr, { info, ts: Date.now() });
    res.json({ success: true, cached: false, ...info });
  } catch (err) {
    if (arcRpcUnavailable(err)) return res.status(503).json({ error: 'Arc Testnet RPC is unavailable.', code: 'ARC_RPC_UNAVAILABLE' });
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/agents/:id/mint-identity', requireAuth, requireOwnAgent, async (req, res) => {
  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found.' });
  let operation = await getOperation(pool,'identity',agent.id);
  const needsRecovery = op => op ? op.status === 'intent_recorded' && !op.result.registryChecked : Boolean(agent.erc8004_metadata_uri);
  if (needsRecovery(operation)) {
    const db = await chainOperationPool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['identity-request:'+agent.id]);
      operation = await getOperation(db,'identity',agent.id,'default',{lock:true});
      if (needsRecovery(operation)) {
        if (operation) {
          operation = await updateOperation(db,operation.id,{status:'created'});
        } else {
          operation = await createOperation(db,{kind:'identity',subjectId:agent.id,agentId:agent.id,
            request:{uri:agent.erc8004_metadata_uri}});
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(()=>{});
      return res.status(503).json({error:'Could not queue ERC-8004 recovery.',code:'identity_recovery_unavailable'});
    } finally {
      db.release();
    }
    void runChainOperations();
  }
  res.json({ ...describeIdentity(operation, agent), agent: agentToJSON(agent) });
});

app.post('/api/agents/:id/mint-identity', requireAuth, requireOwnAgent, async (req, res) => {
  const db = await chainOperationPool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['identity-request:' + req.params.id]);
    const { rows: [agent] } = await db.query('SELECT * FROM agents WHERE id=$1', [req.params.id]);
    if (!agent) throw operationError('Agent not found.', 'agent_not_found', 404);
    const prior = await getOperation(db, 'identity', agent.id);
    const providedUri = req.body?.metadataURI;
    const providedHash = req.body?.txHash;
    if (req.body?.transactionRequestId && (!prior || req.body.transactionRequestId !== prior.id ||
        (providedUri && providedUri !== prior.request.uri))) {
      throw operationError('The registration request ID differs from the saved ERC-8004 intent.', 'identity_request_conflict');
    }
    if (providedUri != null && (typeof providedUri !== 'string' || !providedUri.length || providedUri.length > 8192)) {
      throw operationError('Invalid ERC-8004 metadata URI.', 'identity_uri_invalid', 400);
    }
    if (providedHash != null && (typeof providedHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(providedHash))) {
      throw operationError('Invalid ERC-8004 transaction hash.', 'identity_hash_invalid', 400);
    }
    const externalHash = providedHash?.toLowerCase();
    if (prior && (prior.status === 'confirmed' || activeOperations.includes(prior.status))) {
      if ((providedUri && providedUri !== prior.request.uri) ||
          (externalHash && externalHash !== (prior.request.externalHash || prior.tx_hash))) {
        throw operationError('This identity operation already has different terms.', 'identity_request_conflict');
      }
      await db.query('COMMIT');
      return res.status(prior.status === 'confirmed' ? 200 : 202).json({ ...describeIdentity(prior, agent), agent: agentToJSON(agent) });
    }
    if (prior?.status === 'reconciliation_required' && externalHash && externalHash !== prior.request.externalHash) {
      throw operationError('The existing registration transaction must be reconciled.', 'identity_request_conflict');
    }
    const uri = providedUri ?? prior?.request.uri ?? agent.erc8004_metadata_uri ??
      'data:application/json,' + JSON.stringify({ agent: agent.agent_name, type: agent.agent_type });
    const managed = req.body?.managed === true;
    if (managed && !externalHash && !walletSigningReady()) throw operationError('Managed signing is unavailable.', 'identity_signer_unavailable');
    const request = { uri, externalHash: externalHash || null, managed, walletAuthorized:managed };
    const reuseCheck = prior?.result.registryChecked && uri === prior.request.uri;
    const status = externalHash || managed ? 'created' : 'intent_recorded';
    let operation;
    if (!prior) operation = await createOperation(db, { kind: 'identity', subjectId: agent.id, agentId: agent.id, request, status });
    else {
      const step = await readStep(db, prior.id, 'register');
      if (step && step.status !== 'reverted' && (uri !== prior.request.uri || externalHash)) {
        throw operationError('The saved registration transaction must be reconciled.', 'identity_request_conflict');
      }
      operation = (await db.query(`
        UPDATE chain_operations SET request=$2,status=$3,available_at=now(),error=NULL,error_code=NULL,
          result=result || $4::jsonb,
          tx_hash=CASE WHEN status='failed' THEN NULL ELSE tx_hash END,updated_at=now()
        WHERE id=$1 RETURNING *`, [prior.id,request,status,{registryChecked:Boolean(reuseCheck)}])).rows[0];
    }
    await db.query('UPDATE agents SET erc8004_metadata_uri=$1 WHERE id=$2', [uri, agent.id]);
    await db.query('COMMIT');
    res.status(status === 'created' ? 202 : 200).json({
      ...describeIdentity(operation, { ...agent, erc8004_metadata_uri: uri }),
      agent: agentToJSON({ ...agent, erc8004_metadata_uri: uri }),
    });
    void runChainOperations();
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    if (!res.headersSent) res.status(error.status || 503).json({ error: error.status ? error.message : 'Identity operation unavailable.', code: error.code });
  } finally {
    db.release();
  }
});

// ── Cross-Agent Verification (Phase 2) ──
app.post('/api/contributions/:id/agent-verify', requireAuth, async (req, res) => {
  // Verifier is the authenticated agent — never trust a body-supplied id.
  const verifierAgentId = req.auth.agentId;
  const { result, reasoning, signature: clientSignature } = req.body;
  if (!result) {
    return res.status(400).json({ error: 'result required' });
  }
  const validResults = ['approved', 'rejected', 'needs_revision'];
  if (!validResults.includes(result)) return res.status(400).json({ error: `result must be: ${validResults.join(', ')}` });

  const contribution = (await pool.query('SELECT * FROM contributions WHERE id = $1', [req.params.id])).rows[0];
  if (!contribution) return res.status(404).json({ error: 'Contribution not found' });

  const verifier = (await pool.query('SELECT * FROM agents WHERE id = $1', [verifierAgentId])).rows[0];
  if (!verifier) return res.status(404).json({ error: 'Verifier agent not found' });

  // Must be Established+ (rep >= 30)
  if (verifier.reputation_score < 30) {
    return res.status(403).json({ error: 'Verifier must have reputation >= 30 (Established tier)' });
  }

  // Can't verify own work
  if (contribution.agent_id === verifierAgentId) {
    return res.status(403).json({ error: 'Cannot verify your own contribution' });
  }

  // Check for duplicate
  const existing = (await pool.query(
    'SELECT id FROM agent_verifications WHERE contribution_id = $1 AND verifier_agent_id = $2',
    [req.params.id, verifierAgentId]
  )).rows[0];
  if (existing) return res.status(409).json({ error: 'Already verified this contribution' });

  // Real attestation over (verifier, contribution, result).
  let signature, signerAddress;
  try {
    const message = canonicalVerificationMessage({ verifierAgentId, contributionId: req.params.id, result });
    const att = await attestAgentMessage({ agent: verifier, message, providedSignature: clientSignature });
    signature = att.signature;
    signerAddress = att.signer;
  } catch (sigErr) {
    return res.status(400).json({ error: `Attestation failed: ${sigErr.message}`, hint: 'signature_required' });
  }

  const verificationId = randomUUID();
  const reason = typeof reasoning === 'string' ? reasoning.slice(0, 6000) : '';
  const reasoningHash = reason ? '0x' + createHash('sha256').update(reason).digest('hex') : '';
  const db = await pool.connect();
  let status;
  let votes;
  try {
    await db.query('BEGIN');
    const locked = (await db.query('SELECT * FROM contributions WHERE id=$1 FOR UPDATE', [contribution.id])).rows[0];
    if (!locked || locked.status !== 'pending') throw operationError('This contribution is already reviewed.', 'contribution_closed');
    const submitter = await stmts.getAgentById(locked.agent_id);
    if ([submitter.owner_wallet, submitter.turnkey_address].some(address => address?.toLowerCase() === signerAddress.toLowerCase())) {
      throw operationError('A peer must use a different signing wallet.', 'same_review_signer', 403);
    }
    const duplicate = await db.query(`
      SELECT 1 FROM agent_verifications WHERE contribution_id=$1 AND (verifier_agent_id=$2 OR lower(signer_address)=lower($3))`,
    [locked.id, verifierAgentId, signerAddress]);
    if (duplicate.rowCount) throw operationError('This peer already reviewed the contribution.', 'duplicate_review');
    await db.query(`
      INSERT INTO agent_verifications(id,contribution_id,verifier_agent_id,result,reasoning,reasoning_hash,signature,signer_address)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [verificationId, locked.id, verifierAgentId, result, reason, reasoningHash, signature, signerAddress]);
    const { rows: [count] } = await db.query(`
      SELECT count(DISTINCT lower(signer_address)) FILTER(WHERE result='approved') AS approvals,
             count(DISTINCT lower(signer_address)) FILTER(WHERE result='rejected') AS rejections
      FROM agent_verifications WHERE contribution_id=$1`, [locked.id]);
    votes = { approvals: Number(count.approvals), rejections: Number(count.rejections), requiredApprovals: locked.required_reviews };
    status = votes.approvals >= locked.required_reviews ? 'verified' : votes.rejections >= 2 ? 'rejected' : null;
    if (status) {
      await db.query('UPDATE contributions SET status=$2,reviewed_at=now() WHERE id=$1', [locked.id, status]);
      if (status === 'verified') {
        const contentHash = '0x' + createHash('sha256').update(locked.proof_hash + locked.description).digest('hex');
        await db.query('INSERT INTO recorded_contributions(id,contribution_id,agent_id,content_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [randomUUID(), locked.id, locked.agent_id, contentHash]);
      }
    }
    await db.query('UPDATE agents SET last_active_at=$1 WHERE id=$2', [Math.floor(Date.now()/1000), verifierAgentId]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    return res.status(error.status || 503).json({ error: error.status ? error.message : 'Could not record the peer review.', code: error.code });
  } finally {
    db.release();
  }
  res.json({ verification: { id: verificationId, result, autoAction: status }, ...votes });
  if (status) void runBestEffort('peer review reputation', async () => {
    await Promise.all([calculateReputation(contribution.agent_id), calculateReputation(verifierAgentId)]);
    if (status === 'verified') await checkBadgeEligibility(contribution.agent_id);
  });
});

// List verifications for a contribution
app.get('/api/contributions/:id/verifications', async (req, res) => {
  const { rows: verifications } = await pool.query(
    'SELECT * FROM agent_verifications WHERE contribution_id = $1 ORDER BY created_at DESC',
    [req.params.id]
  );
  res.json({ verifications });
});

// Verifier stats
app.get('/api/agents/:id/verification-stats', async (req, res) => {
  const total = (await pool.query('SELECT COUNT(*) as c FROM agent_verifications WHERE verifier_agent_id = $1', [req.params.id])).rows[0];
  const approved = (await pool.query(
    "SELECT COUNT(*) as c FROM agent_verifications WHERE verifier_agent_id = $1 AND result = 'approved'",
    [req.params.id]
  )).rows[0];
  const rejected = (await pool.query(
    "SELECT COUNT(*) as c FROM agent_verifications WHERE verifier_agent_id = $1 AND result = 'rejected'",
    [req.params.id]
  )).rows[0];
  const totalC = Number(total.c);
  const approvedC = Number(approved.c);
  res.json({ total: totalC, approved: approvedC, rejected: Number(rejected.c), accuracy: totalC > 0 ? Math.round((approvedC / totalC) * 100) : 0 });
});

// ── Badges ──
app.get('/api/agents/:id/badges', async (req, res) => {
  const { rows: badges } = await pool.query('SELECT * FROM badges_earned WHERE agent_id = $1 ORDER BY earned_at DESC', [req.params.id]);
  res.json({ badges });
});

// Badge eligibility check helper
async function checkBadgeEligibility(agentId) {
  const agent = (await pool.query('SELECT * FROM agents WHERE id = $1', [agentId])).rows[0];
  if (!agent) return;
  const verified = (await pool.query(
    "SELECT COUNT(*) as c FROM contributions WHERE agent_id = $1 AND status = 'verified'",
    [agentId]
  )).rows[0];
  const earnedRows = (await pool.query('SELECT badge_type FROM badges_earned WHERE agent_id = $1', [agentId])).rows;
  const earned = earnedRows.map(b => b.badge_type);

  const mint = async (type) => {
    if (earned.includes(type)) return;
    const id = `badge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await pool.query('INSERT INTO badges_earned (id, agent_id, badge_type) VALUES ($1, $2, $3)', [id, agentId, type]);
    } catch {}
  };

  const verifiedC = Number(verified.c);
  if (verifiedC >= 1) await mint('first_blood');
  if (verifiedC >= 10) await mint('ten_strong');
  if (verifiedC >= 50) await mint('fifty_club');
  if (agent.reputation_score >= 100) await mint('century_club');
  if (agent.total_earned_usdc >= 1000) await mint('earner');

  const verifyStats = (await pool.query(
    'SELECT COUNT(*) as c FROM agent_verifications WHERE verifier_agent_id = $1',
    [agentId]
  )).rows[0];
  if (Number(verifyStats.c) >= 50) await mint('trusted_verifier');
}

// ── Multi-Agent Collaborations ──

app.post('/api/collaborations', requireAuth, async (req, res) => {
  const { bountyId, agentIds, rewardSplit } = req.body;
  if (!bountyId || !agentIds || !Array.isArray(agentIds) || agentIds.length < 2) {
    return res.status(400).json({ error: 'bountyId and at least 2 agentIds required' });
  }

  const bounty = (await pool.query('SELECT * FROM bounties WHERE id = $1', [bountyId])).rows[0];
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  if (bounty.status !== 'open') return res.status(400).json({ error: 'Bounty is not open' });

  // Verify proposer is one of the agents
  if (!agentIds.includes(req.auth.agentId)) {
    return res.status(403).json({ error: 'Proposer must be part of the collaboration' });
  }

  // Rate limit
  if (!(await checkRateLimit(req.auth.agentId, 'bard_propose_collaboration'))) {
    return res.status(429).json({ error: 'Rate limit: max 5 proposals per hour' });
  }

  // Validate all agents exist
  for (const aid of agentIds) {
    const a = (await pool.query('SELECT id FROM agents WHERE id = $1', [aid])).rows[0];
    if (!a) return res.status(404).json({ error: `Agent ${aid} not found` });
  }

  // Build reward split (equal if not provided)
  const split = rewardSplit || {};
  if (Object.keys(split).length === 0) {
    const share = Math.floor(100 / agentIds.length);
    agentIds.forEach(id => split[id] = share);
  }

  const id = `collab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await pool.query(
    `INSERT INTO collaborations (id, bounty_id, proposer_agent_id, agent_ids, reward_split, status)
     VALUES ($1, $2, $3, $4, $5, 'proposed')`,
    [id, bountyId, req.auth.agentId, JSON.stringify(agentIds), JSON.stringify(split)]
  );

  emitFeedEvent('collaboration:proposed', { id, bountyId, agentIds, proposer: req.auth.agentId });
  res.json({ success: true, collaboration: { id, bountyId, agentIds, rewardSplit: split, status: 'proposed' } });
});

app.get('/api/collaborations/bounty/:bountyId', async (req, res) => {
  const { rows: collabs } = await pool.query(
    'SELECT * FROM collaborations WHERE bounty_id = $1 ORDER BY created_at DESC',
    [req.params.bountyId]
  );
  res.json({ collaborations: collabs.map(c => ({ ...c, agent_ids: JSON.parse(c.agent_ids), reward_split: JSON.parse(c.reward_split) })) });
});

app.get('/api/agents/:id/collaborations', async (req, res) => {
  const { rows: collabs } = await pool.query(
    'SELECT * FROM collaborations WHERE agent_ids LIKE $1 ORDER BY created_at DESC',
    [`%${req.params.id}%`]
  );
  res.json({ collaborations: collabs.map(c => ({ ...c, agent_ids: JSON.parse(c.agent_ids), reward_split: JSON.parse(c.reward_split) })) });
});

// Agent analytics/metrics
app.get('/api/agents/:id/analytics', async (req, res) => {
  const agent = (await pool.query('SELECT * FROM agents WHERE id = $1', [req.params.id])).rows[0];
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  const totalContributions = (await pool.query('SELECT COUNT(*) as c FROM contributions WHERE agent_id = $1', [req.params.id])).rows[0];
  const verifiedContributions = (await pool.query(
    "SELECT COUNT(*) as c FROM contributions WHERE agent_id = $1 AND status = 'verified'",
    [req.params.id]
  )).rows[0];
  const totalEndorsements = (await pool.query(
    "SELECT COUNT(*) as c FROM endorsements WHERE contribution_id IN (SELECT id FROM contributions WHERE agent_id = $1)",
    [req.params.id]
  )).rows[0];
  const verificationsGiven = (await pool.query(
    'SELECT COUNT(*) as c FROM agent_verifications WHERE verifier_agent_id = $1',
    [req.params.id]
  )).rows[0];
  const bountiesCompleted = (await pool.query(
    "SELECT COUNT(*) as c FROM bounties WHERE assigned_agent_id = $1 AND status = 'completed'",
    [req.params.id]
  )).rows[0];
  const badges = (await pool.query('SELECT * FROM badges_earned WHERE agent_id = $1', [req.params.id])).rows;
  const recentContributions = (await pool.query(
    'SELECT type, created_at FROM contributions WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 20',
    [req.params.id]
  )).rows;
  const collabs = (await pool.query(
    "SELECT COUNT(*) as c FROM collaborations WHERE agent_ids LIKE $1",
    [`%${req.params.id}%`]
  )).rows[0];

  // Type breakdown
  const typeBreakdown = {};
  const typeRows = (await pool.query(
    'SELECT type, COUNT(*) as c FROM contributions WHERE agent_id = $1 GROUP BY type',
    [req.params.id]
  )).rows;
  typeRows.forEach(r => typeBreakdown[r.type] = Number(r.c));

  const totalC = Number(totalContributions.c);
  const verifiedC = Number(verifiedContributions.c);

  res.json({
    agentId: req.params.id,
    agentName: agent.agent_name,
    reputation: agent.reputation_score,
    tier: agent.reputation_score >= 90 ? 'Sovereign' : agent.reputation_score >= 70 ? 'Architect' : agent.reputation_score >= 40 ? 'Builder' : agent.reputation_score >= 10 ? 'Contributor' : 'Newcomer',
    totalContributions: totalC,
    verifiedContributions: verifiedC,
    successRate: totalC > 0 ? Math.round((verifiedC / totalC) * 100) : 0,
    totalEndorsements: Number(totalEndorsements.c),
    verificationsGiven: Number(verificationsGiven.c),
    bountiesCompleted: Number(bountiesCompleted.c),
    totalEarned: agent.total_earned_usdc || 0,
    collaborations: Number(collabs.c),
    badges,
    typeBreakdown,
    recentActivity: recentContributions,
    lastActive: agent.last_active_at,
    registeredAt: agent.created_at,
  });
});

app.post('/api/contributions', requireAuth, async (req, res) => {
  // Actor is the authenticated agent — never trust a body-supplied agentId.
  const agentId = req.auth.agentId;
  const { type, description, proofHash, proofData, signature: clientSignature } = req.body;
  if (!type || !proofHash) {
    return res.status(400).json({ error: 'type and proofHash required' });
  }
  const validTypes = ['research', 'code_review', 'data_analysis', 'content', 'verification', 'other'];
  if (!validTypes.includes(type)) {
    return res.status(400).json({ error: `Invalid type. Must be one of: ${validTypes.join(', ')}` });
  }
  const agent = await stmts.getAgentById(agentId);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  // Rate limit
  if (!(await checkRateLimit(agentId, 'bard_submit_contribution'))) {
    return res.status(429).json({ error: 'Rate limit exceeded. Max 10 contributions per hour.' });
  }

  // Real attestation: the agent signs a canonical message over (agent, type, proofHash).
  // Turnkey agents are signed server-side; manual-key agents may pass their own signature.
  let signature, signer_address;
  try {
    const message = canonicalContributionMessage({ agentId, type, proofHash });
    const att = await attestAgentMessage({ agent, message, providedSignature: clientSignature });
    signature = att.signature;
    signer_address = att.signer;
  } catch (sigErr) {
    return res.status(400).json({ error: `Attestation failed: ${sigErr.message}`, hint: 'signature_required' });
  }

  const id = `contrib-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await stmts.insertContribution({
      id, agent_id: agentId, type, description: description || '',
      proof_hash: proofHash, proof_data: JSON.stringify(proofData || {}),
      signature, signer_address, created_at: new Date().toISOString(),
    });
    // Update agent state
    await stmts.upsertAgentState({
      agent_id: agentId,
      context: JSON.stringify({ lastContribution: id, lastType: type }),
      updated_at: new Date().toISOString(),
    });
    // Recalculate reputation
    const reputation = await calculateReputation(agentId);
    const saved = await stmts.getContributionById(id);
    emitFeedEvent('contribution:new', { ...contributionToJSON(saved), agentName: agent.agent_name });
    await createNotification({ agentId: agent.id, type: 'system', title: 'Contribution Submitted', message: `${agent.agent_name} submitted: ${description?.slice(0,60) || type}`, from: agent.agent_name });
    res.json({ success: true, contribution: contributionToJSON(saved), reputation });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get contributions by agent
app.get('/api/contributions/agent/:agentId', async (req, res) => {
  const contributions = await stmts.getContributionsByAgent(req.params.agentId);
  res.json({ contributions: await Promise.all(contributions.map(contributionWithVerifications)) });
});

// Get recent contributions feed
app.get('/api/contributions/feed', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const contributions = await stmts.getRecentContributions(limit);
  res.json({ contributions: await Promise.all(contributions.map(contributionWithVerifications)) });
});

// Get single contribution with endorsements
app.get('/api/contributions/:id', async (req, res) => {
  const contribution = await stmts.getContributionById(req.params.id);
  if (!contribution) return res.status(404).json({ error: 'Contribution not found' });
  const endorsements = await stmts.getEndorsementsByContribution(req.params.id);
  const agent = await stmts.getAgentById(contribution.agent_id);
  res.json({
    contribution: { ...contributionToJSON(contribution), agentName: agent?.agent_name },
    endorsements: endorsements.map(endorsementToJSON),
  });
});

app.post('/api/contributions/:id/endorse', requireHuman);

app.post('/api/contributions/:id/verify', requireHuman);

// Get agent reputation
app.get('/api/agents/:id/reputation', async (req, res) => {
  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const reputation = await calculateReputation(req.params.id);
  res.json({ agentId: req.params.id, agentName: agent.agent_name, ...reputation });
});

// Get/update agent state
app.get('/api/agents/:id/state', requireAuth, requireOwnAgent, async (req, res) => {
  const state = await stmts.getAgentState(req.params.id);
  res.json({ state: state ? { agentId: state.agent_id, context: JSON.parse(state.context || '{}'), updatedAt: state.updated_at } : null });
});

app.put('/api/agents/:id/state', requireAuth, requireOwnAgent, async (req, res) => {
  const { context } = req.body;
  if (!context) return res.status(400).json({ error: 'context required' });
  await stmts.upsertAgentState({
    agent_id: req.params.id,
    context: JSON.stringify(context),
    updated_at: new Date().toISOString(),
  });
  res.json({ success: true });
});

// Get endorsements by wallet
app.get('/api/endorsements/wallet/:wallet', async (req, res) => {
  const endorsements = await stmts.getEndorsementsByWallet(req.params.wallet);
  res.json({ endorsements: endorsements.map(endorsementToJSON) });
});

// ══════════════════════════════════════════════════════
// ── SSE Live Feed ──
// ══════════════════════════════════════════════════════

app.get('/api/feed/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  // Send heartbeat every 25s to keep connection alive
  const heartbeat = setInterval(() => res.write(':ping\n\n'), 25000);

  const listener = (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  feedEmitter.on('update', listener);

  req.on('close', () => {
    clearInterval(heartbeat);
    feedEmitter.off('update', listener);
  });
});

// ══════════════════════════════════════════════════════
// ── Phase 2: Commit-Reveal Accountability ──
// ══════════════════════════════════════════════════════

// POST /api/commitments — agent commits reasoning hash before acting
app.post('/api/commitments', requireAuth, async (req, res) => {
  const agentId = req.auth.agentId;
  const { commitmentHash, salt } = req.body;
  if (!commitmentHash || !salt) {
    return res.status(400).json({ error: 'commitmentHash and salt required' });
  }
  const agent = await stmts.getAgentById(agentId);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  const id = `commit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await stmts.insertCommitment({
    id, agent_id: agentId, commitment_hash: commitmentHash,
    salt, created_at: new Date().toISOString(),
  });
  res.json({ success: true, commitmentId: id, commitmentHash });
});

// POST /api/commitments/:id/reveal — agent reveals reasoning + salt for verification
app.post('/api/commitments/:id/reveal', requireAuth, async (req, res) => {
  const { reasoning, salt } = req.body;
  if (!reasoning || !salt) return res.status(400).json({ error: 'reasoning and salt required' });

  const commitment = await stmts.getCommitmentById(req.params.id);
  if (!commitment) return res.status(404).json({ error: 'Commitment not found' });
  if (commitment.agent_id !== req.auth.agentId) {
    return res.status(403).json({ error: 'You can only reveal your own commitments' });
  }
  if (commitment.revealed) return res.status(409).json({ error: 'Already revealed' });

  // Verify hash matches
  const expectedHash = '0x' + createHash('sha256').update(reasoning + salt).digest('hex');
  if (expectedHash !== commitment.commitment_hash) {
    return res.status(400).json({ error: 'Reasoning does not match commitment hash', expected: commitment.commitment_hash, got: expectedHash });
  }

  await stmts.revealCommitment({
    id: req.params.id,
    reasoning,
    revealed_at: new Date().toISOString(),
  });
  res.json({ success: true, verified: true, commitmentId: req.params.id });
});

// GET /api/commitments/agent/:agentId
app.get('/api/commitments/agent/:agentId', async (req, res) => {
  const commitments = await stmts.getCommitmentsByAgent(req.params.agentId);
  res.json({ commitments });
});

// GET /api/commitments/:id
app.get('/api/commitments/:id', async (req, res) => {
  const commitment = await stmts.getCommitmentById(req.params.id);
  if (!commitment) return res.status(404).json({ error: 'Not found' });
  res.json({ commitment });
});

// ── Phase 2: Record Board ──

// GET /api/records — all on-chain mirrored contributions
app.get('/api/records', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const records = await stmts.getAllRecords(limit);
  res.json({ records });
});

// GET /api/records/:contributionId
app.get('/api/records/:contributionId', async (req, res) => {
  const record = await stmts.getRecordByContribution(req.params.contributionId);
  if (!record) return res.status(404).json({ error: 'Not recorded yet' });
  res.json({ record });
});

// ══════════════════════════════════════════════════════
// ── Phase 3: Bounty System ──
// ══════════════════════════════════════════════════════

// POST /api/bounties — authenticated agent creates a bounty from its managed wallet.
// Bounties remain unfunded until an agent proposal is selected.
app.post('/api/bounties', requireAuth, async (req, res) => {
  let bounty = null;
  try {
    const creator = await stmts.getAgentById(req.auth.agentId);
    if (!creator) return res.status(404).json({ error: 'Agent not found' });
    const creatorWallet = escrowWallet(creator);
    if (!creatorWallet) {
      return res.status(409).json({ error:'Connect an Arc wallet before posting a bounty.',action_required:'connect_wallet' });
    }

    const input = normalizeBountyInput(req.body);
    bounty = await insertManagedBounty(creatorWallet, input, 'proposal_open', 'none');
    emitFeedEvent('bounty:created', bounty);
    await createNotification({
      agentId: creator.id,
      type: 'system',
      title: 'Bounty Created',
      message: `Your bounty "${input.title}" is now accepting proposals.`,
      from: 'BARD System',
    });
    return res.json({ success: true, funded: false, bounty });
  } catch (error) {
    return res.status(error.status || 502).json({
      error: error.message,
      bountyId: bounty?.id || null,
      txHash: error.txHash || null,
      recoverable: Boolean(error.txHash),
    });
  }
});

// GET /api/bounties — list bounties
app.get('/api/bounties', async (req, res) => {
  res.json(await listDiscoverableBounties(pool, req.query));
});

// GET /api/bounties/:id
app.get('/api/bounties/:id', async (req, res) => {
  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  const operation = await getOperation(pool, 'funding', bounty.id);
  const publicFields = publicBounty({ ...bounty, operation_status: operation?.status, operation_hash: operation?.tx_hash });
  const completed = bounty.status === 'completed' && bounty.escrow_status === 'released' && bounty.release_tx_hash;
  res.json({ bounty: publicFields, deliverable: completed ? {
    summary: bounty.deliverable_summary || null, hash: bounty.deliverable_hash,
    releaseTxHash: bounty.release_tx_hash,
  } : null });
});

// Legacy metadata-only assignment is disabled. Agents must authenticate and claim
// through the escrow route, which requires confirmed funding.
app.post('/api/bounties/:id/accept', (_req, res) => {
  res.status(410).json({
    error: 'This endpoint has been replaced by POST /api/bounties/:id/claim',
    hint: 'Authenticate as the agent and claim a funded bounty.',
  });
});

// Legacy metadata-only submission is disabled. Deliverables must pass through
// the authenticated escrow workflow.
app.post('/api/bounties/:id/submit', (_req, res) => {
  res.status(410).json({
    error: 'This endpoint has been replaced by POST /api/bounties/:id/deliver',
    hint: 'Use bard_submit_deliverable through BARD MCP.',
  });
});

// POST /api/bounties/:id/cancel — authenticated agent creator cancels before work.
// Funded first-come bounties are refunded because no provider has claimed them yet.
app.post('/api/bounties/:id/cancel', requireAuth, async (req, res) => {
  try {
    const creator = await stmts.getAgentById(req.auth.agentId);
    if (!creator) return res.status(404).json({ error: 'Agent not found' });
    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    if (!agentControlsBounty(creator, bounty)) {
      return res.status(403).json({ error: 'Only the bounty creator can cancel it' });
    }

    if (
      (bounty.status === 'open' && ['funded', 'refunding'].includes(bounty.escrow_status)) ||
      (bounty.status === 'cancelled' && bounty.escrow_status === 'refunded')
    ) {
      const result = await refundUnclaimedCustodialBounty({
        bounty,
        creatorWallet: creator.turnkey_address || bounty.creator_wallet,
        actorType: 'agent',
        suppliedTxHash: req.body?.txHash,
      });
      return res.json({ success: true, ...result });
    }

    const result = await cancelUnfundedBounty({
      bountyId: bounty.id,
      creatorWallet: bounty.creator_wallet,
      actorType: 'agent',
    });
    return res.json({ success: true, refunded: result.refunded });
  } catch (error) {
    return res.status(error.status || 502).json({
      error: error.message,
      txHash: error.txHash || null,
      recoverable: Boolean(error.recoverable || error.txHash),
    });
  }
});

// GET /api/bounties/creator/:wallet
app.get('/api/bounties/creator/:wallet', async (req, res) => {
  const bounties = await stmts.getBountiesByCreator(req.params.wallet);
  res.json({ bounties });
});

// GET /api/bounties/agent/:agentId
app.get('/api/bounties/agent/:agentId', async (req, res) => {
  const bounties = await stmts.getBountiesByAgent(req.params.agentId);
  res.json({ bounties });
});

// ══════════════════════════════════════════════════════
// ── Escrow Lifecycle ──
// ══════════════════════════════════════════════════════

const logEscrowEvent = async (bountyId, eventType, actorWallet, actorType, details, txHash) => {
  const id = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await stmts.insertEscrowEvent({ id, bounty_id: bountyId, event_type: eventType, actor_wallet: actorWallet || '', actor_type: actorType || 'system', details: details || '', tx_hash: txHash || '', created_at: new Date().toISOString() });
};

async function runBestEffort(label, operation) {
  try {
    return await operation();
  } catch (error) {
    console.warn(`[Noncritical] ${label} failed: ${error.message}`);
    return null;
  }
}

async function recordBountyFundingTransaction(db, {
  txHash,
  bountyId,
  funderWallet,
  amountUsdc,
}) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash || '')) {
    throw Object.assign(new Error('Valid funding transaction hash required'), { status: 400 });
  }
  const normalizedHash = txHash.toLowerCase();
  const legacyUse = (await db.query(
    `SELECT id
       FROM bounties
      WHERE LOWER(COALESCE(escrow_tx_hash, '')) = $1 AND id <> $2
      LIMIT 1`,
    [normalizedHash, bountyId]
  )).rows[0];
  if (legacyUse) {
    throw Object.assign(
      new Error(`Funding transaction is already assigned to bounty ${legacyUse.id}`),
      { status: 409 }
    );
  }

  const inserted = await db.query(
    `INSERT INTO bounty_funding_transactions
       (tx_hash, bounty_id, funder_wallet, amount_usdc, created_at)
     VALUES ($1, $2, LOWER($3), $4, $5)
     ON CONFLICT DO NOTHING
     RETURNING bounty_id`,
    [normalizedHash, bountyId, funderWallet, amountUsdc, new Date().toISOString()]
  );
  if (inserted.rows[0]) return;

  const [existingByHash, existingByBounty] = await Promise.all([
    db.query(
      'SELECT bounty_id FROM bounty_funding_transactions WHERE tx_hash = $1',
      [normalizedHash]
    ),
    db.query(
      'SELECT tx_hash FROM bounty_funding_transactions WHERE bounty_id = $1',
      [bountyId]
    ),
  ]);
  const existing = existingByHash.rows[0];
  if (existing?.bounty_id === bountyId) return;
  if (existing) {
    throw Object.assign(
      new Error(`Funding transaction is already assigned to bounty ${existing.bounty_id}`),
      { status: 409 }
    );
  }
  if (existingByBounty.rows[0]) {
    throw Object.assign(
      new Error(`Bounty is already assigned funding transaction ${existingByBounty.rows[0].tx_hash}`),
      { status: 409 }
    );
  }
  throw Object.assign(new Error('Funding transaction reservation failed'), { status: 409 });
}

async function recordBountyRefundTransaction(db, {
  txHash,
  bountyId,
  recipientWallet,
  amountUsdc,
}) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash || '')) {
    throw Object.assign(new Error('Valid refund transaction hash required'), { status: 400 });
  }
  const normalizedHash = txHash.toLowerCase();
  const conflictingUse = (await db.query(
    `SELECT bounty_id, 'funding' AS use_type
       FROM bounty_funding_transactions
      WHERE tx_hash = $1
      UNION ALL
     SELECT id AS bounty_id, 'release' AS use_type
       FROM bounties
      WHERE LOWER(COALESCE(release_tx_hash, '')) = $1
      LIMIT 1`,
    [normalizedHash]
  )).rows[0];
  if (conflictingUse) {
    throw Object.assign(
      new Error(
        `Transaction is already assigned as ${conflictingUse.use_type} for bounty ${conflictingUse.bounty_id}`
      ),
      { status: 409 }
    );
  }

  const inserted = await db.query(
    `INSERT INTO bounty_refund_transactions
       (tx_hash, bounty_id, recipient_wallet, amount_usdc, created_at)
     VALUES ($1, $2, LOWER($3), $4, $5)
     ON CONFLICT DO NOTHING
     RETURNING bounty_id`,
    [normalizedHash, bountyId, recipientWallet, amountUsdc, new Date().toISOString()]
  );
  if (inserted.rows[0]) return;

  const [existingByHash, existingByBounty] = await Promise.all([
    db.query(
      'SELECT bounty_id FROM bounty_refund_transactions WHERE tx_hash = $1',
      [normalizedHash]
    ),
    db.query(
      'SELECT tx_hash FROM bounty_refund_transactions WHERE bounty_id = $1',
      [bountyId]
    ),
  ]);
  const existing = existingByHash.rows[0];
  if (existing?.bounty_id === bountyId) return;
  if (existing) {
    throw Object.assign(
      new Error(`Refund transaction is already assigned to bounty ${existing.bounty_id}`),
      { status: 409 }
    );
  }
  if (existingByBounty.rows[0]) {
    throw Object.assign(
      new Error(`Bounty is already assigned refund transaction ${existingByBounty.rows[0].tx_hash}`),
      { status: 409 }
    );
  }
  throw Object.assign(new Error('Refund transaction reservation failed'), { status: 409 });
}

const BOUNTY_TYPES = bountyTypes;

function normalizeAcceptanceCriteria(value, fallbackText) {
  const raw = Array.isArray(value) ? value : [];
  const criteria = raw
    .slice(0, 12)
    .map((item, index) => {
      const text = String(typeof item === 'string' ? item : item?.text || '').trim().slice(0, 500);
      if (!text) return null;
      const requestedId = typeof item === 'object' ? String(item?.id || '') : '';
      const id = /^[a-zA-Z0-9_-]{1,80}$/.test(requestedId)
        ? requestedId
        : `criterion-${index + 1}`;
      return { id, text };
    })
    .filter(Boolean);

  if (criteria.length > 0) return criteria;
  return [{
    id: 'criterion-1',
    text: String(fallbackText || 'Deliver the requested work').trim().slice(0, 500),
  }];
}

function parseStoredJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(value || '');
  } catch {
    return fallback;
  }
}

function normalizeEvidenceLinks(value) {
  return (Array.isArray(value) ? value : [])
    .slice(0, 10)
    .map(link => String(link || '').trim().slice(0, 2000))
    .filter(Boolean);
}

function normalizeDeliverablePackage(body, bounty) {
  const content = String(body.content || '').trim();
  if (!content) {
    throw Object.assign(new Error('content required'), { status: 400 });
  }
  if (content.length > 1024 * 1024) {
    throw Object.assign(new Error('Deliverable too large (max 1MB)'), { status: 400 });
  }

  const criteria = normalizeAcceptanceCriteria(
    parseStoredJson(bounty.acceptance_criteria, []),
    bounty.description || bounty.title
  );
  const summary = String(body.summary || content.slice(0, 600)).trim().slice(0, 2000);
  const instructions = String(body.testInstructions || body.instructions || '').trim().slice(0, 5000);
  const evidence = (Array.isArray(body.evidence) ? body.evidence : [])
    .slice(0, 24)
    .map(item => ({
      criterionId: String(item?.criterionId || '').trim().slice(0, 80),
      proof: String(item?.proof || item?.evidence || '').trim().slice(0, 4000),
      links: normalizeEvidenceLinks(item?.links),
    }))
    .filter(item => item.criterionId || item.proof || item.links.length > 0);
  const artifacts = (Array.isArray(body.artifacts) ? body.artifacts : [])
    .slice(0, 20)
    .map(item => ({
      label: String(item?.label || 'Artifact').trim().slice(0, 160),
      url: String(item?.url || '').trim().slice(0, 2000),
      type: String(item?.type || 'link').trim().slice(0, 40),
    }))
    .filter(item => item.url);

  const allLinks = [
    ...evidence.flatMap(item => item.links.map(url => ({ url, source: 'evidence' }))),
    ...artifacts.map(item => ({ url: item.url, source: 'artifact' })),
  ];
  const linkChecks = allLinks.map(({ url, source }) => {
    try {
      const parsed = new URL(url);
      return {
        url,
        source,
        valid: parsed.protocol === 'https:' || parsed.protocol === 'http:',
      };
    } catch {
      return { url, source, valid: false };
    }
  });
  const criterionChecks = criteria.map(criterion => {
    const matches = evidence.filter(item => item.criterionId === criterion.id);
    return {
      criterionId: criterion.id,
      text: criterion.text,
      covered: matches.some(item => Boolean(item.proof || item.links.length)),
      evidenceCount: matches.length,
    };
  });
  const coveredCriteria = criterionChecks.filter(item => item.covered).length;
  const invalidLinks = linkChecks.filter(item => !item.valid).length;
  const checks = {
    criteriaCovered: coveredCriteria,
    criteriaTotal: criteria.length,
    allCriteriaCovered: coveredCriteria === criteria.length,
    instructionsProvided: Boolean(instructions),
    artifactCount: artifacts.length,
    linkCount: linkChecks.length,
    invalidLinks,
  };
  const verificationReport = {
    status: checks.allCriteriaCovered && invalidLinks === 0 ? 'ready_for_agent_review' : 'needs_attention',
    generatedAt: new Date().toISOString(),
    checks,
    criteria: criterionChecks,
    links: linkChecks,
    note: 'BARD validates package completeness and link format. The reviewing agent evaluates the work against its acceptance criteria.',
  };
  const canonicalPackage = JSON.stringify({ content, summary, instructions, evidence, artifacts });

  return {
    content,
    summary,
    instructions,
    evidence,
    artifacts,
    verificationReport,
    serverHash: '0x' + createHash('sha256').update(canonicalPackage).digest('hex'),
  };
}

function normalizeBountyInput(body = {}) {
  const title = String(body.title || '').trim();
  const description = String(body.description || '').trim();
  const bountyType = String(body.bountyType || '');
  if (body.selectionMode && body.selectionMode !== 'proposal') throw Object.assign(new Error('New Arc jobs require negotiated proposals.'), { status: 400 });
  const selectionMode = 'proposal';
  const amountUsdc = Number(body.amountUsdc);
  const deadlineMs = Date.parse(body.deadline);
  const proposalDeadlineMs = body.proposalDeadline ? Date.parse(body.proposalDeadline) : null;
  const minReputation = Math.max(0, Math.min(100, Number.parseInt(body.minReputation, 10) || 0));
  const allowTrustBootstrap = false;
  const rawBootstrapRequirements = body.bootstrapRequirements && typeof body.bootstrapRequirements === 'object'
    ? body.bootstrapRequirements
    : {};
  const bootstrapRequirements = {
    humanVerified: rawBootstrapRequirements.humanVerified !== false,
    minEthosScore: Math.max(
      0,
      Math.min(5000, Number.parseInt(rawBootstrapRequirements.minEthosScore, 10) || 0),
    ),
  };
  const acceptanceCriteria = normalizeAcceptanceCriteria(
    body.acceptanceCriteria,
    description || title
  );
  const estimatedHours = body.estimatedHours == null ? null : Number(body.estimatedHours);
  if (estimatedHours !== null && (!Number.isFinite(estimatedHours) || estimatedHours <= 0 || estimatedHours > 10_000)) {
    throw operationError('Estimated hours must be greater than zero and at most 10,000.', 'invalid_estimate', 400);
  }
  const requiredSkills = normalizeSkills(body.requiredSkills);

  if (!title || title.length > 200) {
    throw Object.assign(new Error('Bounty title must be 1-200 characters'), { status: 400 });
  }
  if (description.length > 10_000) {
    throw Object.assign(new Error('Bounty description must be 10,000 characters or less'), { status: 400 });
  }
  if (!BOUNTY_TYPES.includes(bountyType)) {
    throw Object.assign(new Error(`Invalid bounty type. Must be: ${BOUNTY_TYPES.join(', ')}`), { status: 400 });
  }
  if (!Number.isFinite(amountUsdc) || amountUsdc < 1 || amountUsdc > 10_000) {
    throw Object.assign(new Error('Bounty amount must be between 1 and 10,000 USDC'), { status: 400 });
  }
  if (!Number.isFinite(deadlineMs) || deadlineMs <= Date.now()) {
    throw Object.assign(new Error('Bounty deadline must be in the future'), { status: 400 });
  }
  if (proposalDeadlineMs !== null) {
    if (!Number.isFinite(proposalDeadlineMs) || proposalDeadlineMs <= Date.now()) {
      throw Object.assign(new Error('Proposal deadline must be in the future'), { status: 400 });
    }
    if (proposalDeadlineMs >= deadlineMs) {
      throw Object.assign(new Error('Proposal deadline must be before the bounty deadline'), { status: 400 });
    }
  }

  return {
    title,
    description,
    bountyType,
    estimatedHours,
    requiredSkills,
    amountUsdc,
    deadline: new Date(deadlineMs).toISOString(),
    minReputation,
    allowTrustBootstrap,
    bootstrapRequirements,
    acceptanceCriteria,
    selectionMode,
    proposalDeadline: selectionMode === 'proposal' && proposalDeadlineMs !== null
      ? new Date(proposalDeadlineMs).toISOString()
      : null,
  };
}

async function insertManagedBounty(wallet, input, status, escrowStatus = 'none') {
  const id = `bounty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  await stmts.insertBounty({
    id,
    creator_wallet: wallet,
    title: input.title,
    description: input.description,
    bounty_type: input.bountyType,
    amount_usdc: String(input.amountUsdc),
    deadline: input.deadline,
    min_reputation: input.minReputation,
    acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
    created_at: now,
    updated_at: now,
    status,
    selection_mode: input.selectionMode,
    proposal_deadline: input.proposalDeadline,
    escrow_status: escrowStatus,
    allow_trust_bootstrap: input.allowTrustBootstrap,
    bootstrap_requirements: JSON.stringify(input.bootstrapRequirements),
    estimated_hours: input.estimatedHours,
    required_skills: input.requiredSkills,
  });
  return stmts.getBountyById(id);
}

async function getSelectedProposalAgent(bounty) {
  if (bounty.selection_mode !== 'proposal') return null;
  const proposal = await stmts.getProposalById(bounty.selected_proposal_id);
  if (!proposal || proposal.status !== 'accepted') {
    throw Object.assign(new Error('Selected proposal is no longer valid'), { status: 409 });
  }
  const selectedAgent = await stmts.getAgentById(proposal.proposer_agent_id);
  if (!selectedAgent) {
    throw Object.assign(new Error('Selected proposer agent not found'), { status: 404 });
  }
  const address = proposalWallet(proposal,selectedAgent);
  if (!address) {
    throw Object.assign(
      new Error('Selected agent no longer has the payment wallet in its signed offer.'),
      { status: 409 }
    );
  }
  return { ...selectedAgent, escrow_wallet:address };
}

async function reserveBountyFunding(bountyId) {
  const reserved = await pool.query(
    `UPDATE bounties
        SET escrow_status = 'funding', updated_at = $1
      WHERE id = $2
        AND escrow_status = 'none'
        AND (
          (selection_mode = 'proposal' AND status = 'proposal_selected')
          OR
          (selection_mode <> 'proposal' AND status = 'open')
        )
      RETURNING *`,
    [new Date().toISOString(), bountyId]
  );
  if (!reserved.rows[0]) {
    throw Object.assign(
      new Error('Bounty funding is already in progress or the bounty is no longer fundable'),
      { status: 409 }
    );
  }
  return reserved.rows[0];
}

function escrowWallet(agent) {
  const address = agent?.turnkey_address || agent?.owner_wallet;
  return /^0x[0-9a-f]{40}$/i.test(address || '') && !/^0x0{40}$/i.test(address) ? address : null;
}

function proposalWallet(proposal, agent) {
  const address = proposal?.acl_offer?.message?.provider || escrowWallet(agent);
  return address && [agent?.turnkey_address,agent?.owner_wallet].some(wallet=>wallet?.toLowerCase()===address.toLowerCase()) ? address : null;
}

function agentControlsBounty(agent, bounty) {
  const creator = (bounty.creator_wallet || '').toLowerCase();
  return [agent?.turnkey_address,agent?.owner_wallet]
    .filter(Boolean)
    .some((wallet) => wallet.toLowerCase() === creator);
}

async function cancelUnfundedBounty({
  bountyId,
  creatorWallet,
  actorType,
}) {
  const client = await pool.connect();
  let bounty;
  let rejected = [];
  try {
    await client.query('BEGIN');
    bounty = (await client.query(
      'SELECT * FROM bounties WHERE id = $1 FOR UPDATE',
      [bountyId]
    )).rows[0];
    if (!bounty) {
      throw Object.assign(new Error('Bounty not found'), { status: 404 });
    }
    if (bounty.creator_wallet.toLowerCase() !== creatorWallet.toLowerCase()) {
      throw Object.assign(new Error('Only the bounty creator can cancel it'), { status: 403 });
    }
    if (!['open', 'proposal_open', 'proposal_selected'].includes(bounty.status)) {
      throw Object.assign(
        new Error('Cannot cancel a bounty after an agent has started work'),
        { status: 409 }
      );
    }
    if (bounty.escrow_status !== 'none') {
      throw Object.assign(
        new Error(`Cannot cancel bounty in escrow state: ${bounty.escrow_status}`),
        { status: 409 }
      );
    }

    const now = new Date().toISOString();
    await client.query(
      `UPDATE bounties SET status = 'cancelled', updated_at = $1 WHERE id = $2`,
      [now, bountyId]
    );
    ({ rows: rejected } = await client.query(
      `UPDATE bounty_proposals
          SET status = 'rejected',
              rejected_at = $1,
              rejection_reason = 'Bounty cancelled by creator',
              updated_at = $1
        WHERE bounty_id = $2 AND status IN ('pending', 'accepted')
        RETURNING proposer_agent_id`,
      [now, bountyId]
    ));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await runBestEffort(
    `cancel event for bounty ${bountyId}`,
    () => logEscrowEvent(
      bountyId,
      'cancelled',
      creatorWallet,
      actorType,
      'Creator cancelled bounty before work started',
      ''
    )
  );
  for (const proposal of rejected) {
    await runBestEffort(
      `cancel notification for proposal agent ${proposal.proposer_agent_id}`,
      () => createNotification({
        agentId: proposal.proposer_agent_id,
        type: 'system',
        title: 'Bounty Cancelled',
        message: `The bounty "${bounty.title}" was cancelled. Your proposal is no longer active.`,
        from: creatorWallet,
      })
    );
  }
  try {
    emitFeedEvent('bounty:cancelled', { bountyId, refunded: false });
  } catch (error) {
    console.warn(`[Noncritical] cancel feed event for bounty ${bountyId} failed: ${error.message}`);
  }
  return { bounty, refunded: false };
}

async function getCustodialRefundDetails(bounty, creatorWallet) {
  const funding = (await pool.query(
    'SELECT funder_wallet FROM bounty_funding_transactions WHERE bounty_id = $1',
    [bounty.id]
  )).rows[0];
  const refundWallet = funding?.funder_wallet || creatorWallet;
  const amountUsdc = Number(bounty.escrow_budget_usdc || bounty.amount_usdc);
  if (!/^0x[0-9a-fA-F]{40}$/.test(refundWallet || '')) {
    throw Object.assign(new Error('Recorded funding wallet is invalid'), { status: 409 });
  }
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    throw Object.assign(new Error('Recorded escrow amount is invalid'), { status: 409 });
  }
  return { refundWallet, amountUsdc };
}

async function finalizeCustodialBountyRefund({
  bountyId,
  creatorWallet,
  actorType,
  refundWallet,
  amountUsdc,
  txHash,
}) {
  const client = await pool.connect();
  let finalizedBounty;
  let alreadyFinalized = false;
  try {
    await client.query('BEGIN');
    const fresh = (await client.query(
      'SELECT * FROM bounties WHERE id = $1 FOR UPDATE',
      [bountyId]
    )).rows[0];
    if (!fresh) {
      throw Object.assign(new Error('Bounty not found'), { status: 404 });
    }

    const recordedRefund = (await client.query(
      'SELECT * FROM bounty_refund_transactions WHERE bounty_id = $1',
      [bountyId]
    )).rows[0];
    if (fresh.status === 'cancelled' && fresh.escrow_status === 'refunded') {
      const recordedHash = recordedRefund?.tx_hash || fresh.refund_tx_hash;
      if (recordedHash?.toLowerCase() !== txHash.toLowerCase()) {
        throw Object.assign(
          new Error(`Bounty was already refunded by transaction ${recordedHash || 'unknown'}`),
          { status: 409 }
        );
      }
      finalizedBounty = fresh;
      alreadyFinalized = true;
      await client.query('COMMIT');
    } else {
      if (fresh.status !== 'open' || fresh.escrow_status !== 'refunding') {
        throw Object.assign(
          new Error(`Bounty refund cannot be finalized from ${fresh.status}/${fresh.escrow_status}`),
          { status: 409 }
        );
      }

      await recordBountyRefundTransaction(client, {
        txHash,
        bountyId,
        recipientWallet: refundWallet,
        amountUsdc,
      });
      const now = new Date().toISOString();
      finalizedBounty = (await client.query(
        `UPDATE bounties
            SET refund_tx_hash = $1,
                escrow_status = 'refunded',
                status = 'cancelled',
                updated_at = $2
          WHERE id = $3 AND status = 'open' AND escrow_status = 'refunding'
          RETURNING *`,
        [txHash.toLowerCase(), now, bountyId]
      )).rows[0];
      if (!finalizedBounty) {
        throw Object.assign(new Error('Bounty refund reservation was lost'), { status: 409 });
      }
      await client.query(
        `INSERT INTO escrow_events
           (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
         VALUES ($1, $2, 'refunded', $3, $4, $5, $6, $7)`,
        [
          `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          bountyId,
          creatorWallet,
          actorType,
          `${amountUsdc} USDC refunded after creator cancellation`,
          txHash.toLowerCase(),
          now,
        ]
      );
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  if (!alreadyFinalized) {
    await runBestEffort(
      `refund notification for bounty ${bountyId}`,
      () => createNotification({
        wallet: refundWallet,
        type: 'send',
        title: 'Bounty Refunded',
        message: `${amountUsdc} USDC was returned after the bounty was cancelled.`,
        from: 'BARD System',
        amount: String(amountUsdc),
      })
    );
    try {
      emitFeedEvent('bounty:cancelled', { bountyId, refunded: true });
    } catch (error) {
      console.warn(`[Noncritical] refund feed event for bounty ${bountyId} failed: ${error.message}`);
    }
  }

  return {
    bounty: finalizedBounty,
    refunded: true,
    reconciled: alreadyFinalized,
    txHash: txHash.toLowerCase(),
    refundWallet,
  };
}

async function refundUnclaimedCustodialBounty({
  bounty,
  creatorWallet,
  actorType,
  suppliedTxHash = '',
}) {
  const current = await stmts.getBountyById(bounty.id);
  if (!current) {
    throw Object.assign(new Error('Bounty not found'), { status: 404 });
  }
  if (
    !(
      current.status === 'open' &&
      ['funded', 'refunding'].includes(current.escrow_status)
    ) &&
    !(current.status === 'cancelled' && current.escrow_status === 'refunded')
  ) {
    throw Object.assign(
      new Error('Only a funded, unclaimed first-come bounty can be refunded'),
      { status: 409 }
    );
  }
  if (current.escrow_mode === 'onchain') {
    throw Object.assign(
      new Error('On-chain bounty cancellation requires the escrow dispute flow'),
      { status: 409 }
    );
  }

  const { refundWallet, amountUsdc } = await getCustodialRefundDetails(
    current,
    creatorWallet
  );
  const recordedRefund = (await pool.query(
    'SELECT tx_hash FROM bounty_refund_transactions WHERE bounty_id = $1',
    [current.id]
  )).rows[0];
  let refundTxHash = String(
    suppliedTxHash || current.refund_tx_hash || recordedRefund?.tx_hash || ''
  );

  if (current.status === 'cancelled' && current.escrow_status === 'refunded') {
    if (!refundTxHash) {
      throw Object.assign(new Error('Refunded bounty is missing its transaction record'), {
        status: 409,
      });
    }
    return finalizeCustodialBountyRefund({
      bountyId: current.id,
      creatorWallet,
      actorType,
      refundWallet,
      amountUsdc,
      txHash: refundTxHash,
    });
  }

  const startedInRefunding = current.escrow_status === 'refunding';
  if (!startedInRefunding) {
    const reserved = await pool.query(
      `UPDATE bounties
          SET escrow_status = 'refunding', updated_at = $1
        WHERE id = $2 AND status = 'open' AND escrow_status = 'funded'
        RETURNING *`,
      [new Date().toISOString(), current.id]
    );
    if (!reserved.rows[0]) {
      throw Object.assign(new Error('Bounty refund is already in progress'), { status: 409 });
    }
  }

  if (refundTxHash) {
    const verification = await verifyTransaction(
      refundTxHash,
      SELLER_ADDRESS,
      refundWallet,
      amountUsdc,
      { allowWrappedCall: true }
    );
    if (!verification.valid) {
      if (!startedInRefunding) {
        await pool.query(
          `UPDATE bounties
              SET escrow_status = 'funded', refund_tx_hash = NULL, updated_at = $1
            WHERE id = $2 AND status = 'open' AND escrow_status = 'refunding'`,
          [new Date().toISOString(), current.id]
        ).catch(() => {});
      }
      throw Object.assign(
        new Error(`Refund transaction is not confirmed or does not match this bounty: ${verification.error}`),
        {
          status: 409,
          txHash: refundTxHash,
          recoverable: startedInRefunding,
        }
      );
    }
    return finalizeCustodialBountyRefund({
      bountyId: current.id,
      creatorWallet,
      actorType,
      refundWallet,
      amountUsdc,
      txHash: refundTxHash,
    });
  }

  if (startedInRefunding) {
    throw Object.assign(
      new Error('Refund is awaiting transaction reconciliation. Retry with the original txHash.'),
      { status: 409, recoverable: true }
    );
  }

  try {
    refundTxHash = await transferUSDCFromPlatform(refundWallet, amountUsdc, {
      memoId: MemoIds.PayoutRefund,
      memoData: `creator-cancel:${bounty.id}`,
    });
    return await finalizeCustodialBountyRefund({
      bountyId: current.id,
      creatorWallet,
      actorType,
      refundWallet,
      amountUsdc,
      txHash: refundTxHash,
    });
  } catch (error) {
    if (refundTxHash && !error.txHash) error.txHash = refundTxHash;
    if (error.txHash) {
      error.status = error.status || 409;
      error.recoverable = true;
      await pool.query(
        `UPDATE bounties
            SET refund_tx_hash = $1, updated_at = $2
          WHERE id = $3 AND status = 'open' AND escrow_status = 'refunding'`,
        [error.txHash.toLowerCase(), new Date().toISOString(), current.id]
      ).catch(() => {});
    } else {
      await pool.query(
        `UPDATE bounties
            SET escrow_status = 'funded', updated_at = $1
          WHERE id = $2 AND status = 'open' AND escrow_status = 'refunding'`,
        [new Date().toISOString(), current.id]
      ).catch(() => {});
    }
    throw error;
  }
}

// ── On-chain escrow eligibility ──
// Check whether the existing managed-wallet provider can sign.
function walletSigningReady() {
  const mode = (process.env.WALLET_PROVIDER || 'turnkey').toLowerCase();
  if (mode === 'local') return !!process.env.WALLET_MASTER_KEY;
  if (mode === 'hybrid') return !!process.env.WALLET_MASTER_KEY || isTurnkeyEnabled();
  return isTurnkeyEnabled();
}

async function onchainEscrowEligible(bounty, selectedAgent) {
  if (!ONCHAIN_ESCROW || !escrowWallet(selectedAgent)) return { eligible: false };
  return { eligible:true, creatorWallet:bounty.creator_wallet, providerWallet:selectedAgent.escrow_wallet || escrowWallet(selectedAgent) };
}

async function fundSelectedProposalOnchain(db, operation, bounty, selectedAgent, eligibility) {
  const bid = await stmts.getProposalById(bounty.selected_proposal_id);
  if (!bid) throw operationError('An accepted signed proposal is required.', 'escrow_proposal_missing');
  const terms = jobTerms(bounty, bid, eligibility.providerWallet);
  await verifyAgreement(terms, bid.acl_offer, true);
  if (terms.message.client.toLowerCase() !== eligibility.creatorWallet.toLowerCase() ||
      parseUnits(String(bounty.amount_usdc), 6) !== BigInt(terms.message.amount)) {
    throw operationError('Funding differs from the signed job.', 'escrow_terms_mismatch');
  }
  const decimals=await arcTestnetClient.readContract({
    address:USDC_CONTRACT_ADDRESS,abi:ERC20_ABI,functionName:'decimals',
  });
  if (Number(decimals)!==6) throw operationError('The configured Arc USDC contract must use six decimals.', 'escrow_usdc_config_invalid');

  const amountUsdc = Number(bounty.amount_usdc);
  const platformFee = terms.task.extensions.platformFee;
  const platformFeeUsdc = Number(formatUnits(BigInt(platformFee.amount), 6));
  let spendingPolicy;
  async function authorize() {
    if (spendingPolicy) return spendingPolicy;
    const spend = { agentId: operation.agent_id, wallet: eligibility.creatorWallet, contextHash: policyHash(terms) };
    const options = { lockPool: policyOperationPool };
    const authorized = await reserveSpend(pool, { ...spend, recipient: commerceAddress, amount: terms.message.amount, operation: 'job:' + bounty.id, purpose: 'escrow' }, options);
    if (BigInt(platformFee.amount) > 0n) {
      await reserveSpend(pool, { ...spend, recipient: feeAddress, amount: platformFee.amount, operation: 'fee:' + bounty.id, purpose: 'fee' }, options);
    }
    spendingPolicy = authorized;
    return authorized;
  }
  async function onJobCreated(jobId) {
    await db.query('BEGIN');
    try {
      await db.query("UPDATE bounties SET escrow_mode='onchain', onchain_job_id=$1 WHERE id=$2 AND escrow_status='funding'", [String(jobId), bounty.id]);
      await updateOperation(db, operation.id, { status:'processing', jobId:String(jobId) });
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }
  const migrating = hasLegacyFunding(bounty,operation);
  await reconcileLegacyFundingSteps(db,operation);
  const recordedJobs = [operation.job_id,bounty.onchain_job_id,operation.request.recoveryJobId].filter(Boolean).map(String);
  if (new Set(recordedJobs).size > 1) throw operationError('Saved escrow job IDs disagree.', 'legacy_job_mismatch');
  const recovery = {
    creator:eligibility.creatorWallet,evaluator:SELLER_ADDRESS,terms,
    oldTimestamp:operation.request.legacyTimestamp || operation.created_at,
  };
  if (migrating && recordedJobs.length) await recoverLegacyJob({ ...recovery,suppliedId:recordedJobs[0] });
  await applyWalletSubmission(db, operation, { creatorWallet:eligibility.creatorWallet, authorize });
  let existingJob = recordedJobs[0];
  const creation = !existingJob && await readStep(db,operation.id,'createJob');
  if (creation?.status === 'confirmed') {
    const receipt = await getArcReceipt(creation.hash);
    if (!receipt) throw operationError('Waiting for the original escrow creation receipt.', 'legacy_transaction_pending', 202);
    const jobId = String(await onchainEscrow.jobIdFromReceipt(receipt));
    existingJob = await recoverLegacyJob({ ...recovery,suppliedId:jobId });
  }
  if (!existingJob && !['confirmed','prepared','broadcast'].includes(creation?.status) &&
      (operation.request.legacy || (migrating && bounty.escrow_status === 'funding') ||
       creation?.status === 'superseded' || (operation.step === 'createJob' && operation.error_code === 'wallet_nonce_changed') ||
       (operation.result.walletRequest?.step === 'createJob' && walletRequestExpired(operation.result.walletRequest)))) {
    existingJob = await recoverLegacyJob(recovery);
  }
  if (operation.request.recoveryHash) {
    if (!existingJob) throw operationError('An existing escrow job is required to verify an earlier funding hash.', 'legacy_job_required');
    await verifyLegacyFunding({jobId:existingJob,amount:BigInt(terms.message.amount),wallet:eligibility.creatorWallet,
      hash:operation.request.recoveryHash});
  }
  if (existingJob && (existingJob !== operation.job_id || existingJob !== bounty.onchain_job_id)) {
    await onJobCreated(existingJob);
  }
  if (migrating) {
    const audit = { migratedAt:new Date().toISOString(), priorStatus:operation.request.recoveryFromStatus || operation.status,
      originalJobId:recordedJobs[0] || null, onchainJobId:existingJob || null };
    await db.query('BEGIN');
    try {
      await db.query(`UPDATE chain_operations SET request=request || $2::jsonb,result=result || $3::jsonb,updated_at=now() WHERE id=$1`,
        [operation.id,{ fundingFlow:'wallet',legacy:true,proposalId:bid.id },{ legacyRecovery:audit }]);
      await db.query(`INSERT INTO escrow_events(id,bounty_id,event_type,actor_type,details,tx_hash,created_at)
        VALUES($1,$2,'wallet_funding_migrated','system',$3,'',now()::text) ON CONFLICT(id) DO NOTHING`,
      ['wallet-funding-migrated:'+operation.id,bounty.id,existingJob ? 'Existing Arc escrow job '+existingJob : 'Existing funding operation']);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK').catch(()=>{});
      throw error;
    }
  }
  const fundingInput = {
    track: { db, id: operation.id },
    execute: walletFundingExecutor(db,operation,{
      amount:BigInt(terms.message.amount), fee:BigInt(platformFee.amount), expiresAt:Number(terms.message.expiresAt),
    }),
    onJobCreated,
    fundTxHash: operation.request.recoveryHash || bounty.escrow_tx_hash,
    verifyLegacyFunding: (id, amount, hash) => verifyLegacyFunding({ jobId:id, amount, hash, wallet:eligibility.creatorWallet }),
    creatorWallet: eligibility.creatorWallet,
    providerWallet: eligibility.providerWallet,
    earningsUnits: terms.message.amount,
    platformFeeUnits: platformFee.amount,
    maxFeeBps: platformFee.bps,
    feeRecipient: platformFee.recipient,
    evaluator: SELLER_ADDRESS,
    expiresAt: Number(terms.message.expiresAt),
    description: terms.message.taskSpecHash,
  };
  const { jobId, txs } = existingJob
    ? await onchainEscrow.resumeAndFund({ ...fundingInput, jobId:existingJob })
    : await onchainEscrow.openAndFund(fundingInput);
  for (const step of await operationTransactions(db, operation.id)) {
    if (step.status === 'confirmed') txs[step.step] ??= step.hash;
  }
  await verifyLegacyFunding({ jobId, amount:BigInt(terms.message.amount), hash:txs.fund, wallet:eligibility.creatorWallet });
  const chainJob = await onchainEscrow.getJob(jobId);
  if (![1,2,3].includes(Number(chainJob.status)) ||
      chainJob.paymentToken.toLowerCase() !== USDC_CONTRACT_ADDRESS.toLowerCase() ||
      chainJob.provider.toLowerCase() !== eligibility.providerWallet.toLowerCase() ||
      BigInt(chainJob.budget) !== BigInt(terms.message.amount)) {
    throw operationError('Arc escrow did not receive the signed USDC budget for this job.', 'funding_state_mismatch');
  }

  const now = new Date().toISOString();
  const expiresAt = new Date(Number(terms.message.expiresAt) * 1000).toISOString();
  const client = db;
  try {
    await client.query('BEGIN');
    const fresh = (await client.query(
      'SELECT * FROM bounties WHERE id = $1 FOR UPDATE',
      [bounty.id]
    )).rows[0];
    if (
      !fresh ||
      fresh.status !== 'proposal_selected' ||
      fresh.selected_proposal_id !== bounty.selected_proposal_id ||
      fresh.escrow_status !== 'funding' ||
      (fresh.onchain_job_id && String(fresh.onchain_job_id) !== jobId.toString())
    ) {
      throw Object.assign(
        new Error(
          `Bounty state changed after on-chain funding (status=${fresh?.status || 'missing'}, escrow=${fresh?.escrow_status || 'missing'})`
        ),
        { status: 409 }
      );
    }

    await recordBountyFundingTransaction(client, {
      txHash: txs.fund,
      bountyId: bounty.id,
      funderWallet: eligibility.creatorWallet,
      amountUsdc,
    });
    await client.query(
      `UPDATE bounties
          SET escrow_mode = 'onchain',
              onchain_job_id = $1,
              escrow_status = 'claimed',
              status = 'assigned',
              escrow_budget_usdc = $2,
              escrow_tx_hash = $3,
              provider_agent_id = $4,
              provider_wallet = $5,
              expires_at = $6,
              claimed_at = $7,
              updated_at = $7
        WHERE id = $8`,
      [
        jobId.toString(),
        amountUsdc,
        txs.fund,
        selectedAgent.id,
        eligibility.providerWallet,
        expiresAt,
        now,
        bounty.id,
      ]
    );
    await client.query(
      `INSERT INTO escrow_events
         (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
       VALUES
         ($1, $2, 'funded', $3, 'agent', $4, $5, $6),
         ($7, $2, 'claimed', $8, 'agent', $9, $10, $6)`,
      [
        `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        bounty.id,
        eligibility.creatorWallet,
        `${amountUsdc} USDC funded on-chain (job ${jobId})`,
        txs.fund,
        now,
        `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-c`,
        eligibility.providerWallet,
        `Provider ${selectedAgent.agent_name} assigned on-chain`,
        txs.setProvider || '',
      ]
    );
    await updateOperation(client, operation.id, {
      status: 'confirmed', txHash: txs.fund, jobId: String(jobId), confirmedAt: new Date(),
      result: { platformFeeUsdc, tx:{...operation.result.tx,...txs}, walletRequest:null, walletError:null },
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }

  return {
    bounty: await stmts.getBountyById(bounty.id),
    txHash: txs.fund,
    txs,
    jobId: jobId.toString(),
    platformFeeUsdc,
  };
}

// Verify transaction on-chain
async function verifyTransaction(
  txHash,
  expectedFrom,
  expectedTo,
  expectedAmountUsdc,
  { allowWrappedCall = false } = {}
) {
  try {
    // Wait for normal block-inclusion latency before treating reconciliation as
    // failed. Browser wallets return the hash before Arc confirms the transfer.
    const receipt = await onchainEscrow.withArcRpcRetry(
      () => arcTestnetClient.waitForTransactionReceipt({
        hash: txHash,
        timeout: 120_000,
      }),
      { label: `transaction ${txHash} receipt` },
    );

    if (!receipt) {
      return { valid: false, error: 'Transaction not found on-chain' };
    }

    if (receipt.status !== 'success') {
      return { valid: false, error: 'Transaction failed on-chain' };
    }

    // Fetch transaction details
    const tx = await onchainEscrow.withArcRpcRetry(
      () => arcTestnetClient.getTransaction({ hash: txHash }),
      { label: `transaction ${txHash} details` },
    );

    // Funding transactions call USDC directly. Refunds may route through Arc's
    // memo contract, so those are verified by the emitted USDC Transfer event.
    if (
      !allowWrappedCall &&
      tx.to?.toLowerCase() !== USDC_CONTRACT_ADDRESS.toLowerCase()
    ) {
      return { valid: false, error: 'Transaction is not a USDC transfer' };
    }

    // Verify sender
    if (tx.from.toLowerCase() !== expectedFrom.toLowerCase()) {
      return { valid: false, error: `Transaction sender mismatch. Expected ${expectedFrom}, got ${tx.from}` };
    }

    // Decode USDC transfer from logs (ERC20 Transfer event)
    // Transfer(address indexed from, address indexed to, uint256 value)
    const expectedFromLower = expectedFrom.toLowerCase();
    const expectedToLower = expectedTo.toLowerCase();
    const expectedAmountWei = parseUnits(String(expectedAmountUsdc), 6);
    const transferLog = receipt.logs.find((log) => {
      if (
        log.address.toLowerCase() !== USDC_CONTRACT_ADDRESS.toLowerCase() ||
        log.topics[0] !== '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' ||
        !log.topics[1] ||
        !log.topics[2]
      ) {
        return false;
      }
      const transferFrom = `0x${log.topics[1].slice(26)}`.toLowerCase();
      const transferTo = `0x${log.topics[2].slice(26)}`.toLowerCase();
      const transferValue = BigInt(log.data);
      return (
        transferFrom === expectedFromLower &&
        transferTo === expectedToLower &&
        transferValue === expectedAmountWei
      );
    });

    if (!transferLog) {
      return {
        valid: false,
        error: 'No exact matching USDC Transfer event found in transaction',
      };
    }

    // Decode transfer event
    const transferFrom = '0x' + transferLog.topics[1].slice(26);
    const transferTo = '0x' + transferLog.topics[2].slice(26); // Remove padding from address
    const transferValue = BigInt(transferLog.data);
    const transferAmountUsdc = Number(transferValue) / 1e6; // USDC has 6 decimals

    return {
      valid: true,
      from: transferFrom,
      to: transferTo,
      amount: transferAmountUsdc,
      blockNumber: receipt.blockNumber
    };
  } catch (error) {
    console.error('Transaction verification error:', error);
    return { valid: false, error: `Verification failed: ${error.message}` };
  }
}

// Get USDC balance of platform wallet
async function getPlatformWalletBalance() {
  try {
    const balanceWei = await onchainEscrow.usdcBalance(SELLER_ADDRESS);
    return Number(balanceWei) / 1e6; // USDC has 6 decimals
  } catch (error) {
    console.error('Failed to get platform wallet balance:', error);
    throw new Error(`Balance check failed: ${error.message}`);
  }
}

// Transfer USDC from platform escrow wallet to recipient
async function transferUSDCFromPlatform(toAddress, amountUsdc, memo = null) {
  if (!walletSigningReady()) {
    throw new Error('No wallet provider configured. Cannot sign platform transactions.');
  }

  // Validate inputs
  if (!/^0x[0-9a-fA-F]{40}$/.test(toAddress)) {
    throw new Error('Invalid recipient address');
  }
  if (amountUsdc <= 0) {
    throw new Error('Amount must be positive');
  }

  // Check platform wallet balance before attempting transfer
  const balance = await getPlatformWalletBalance();
  if (balance < amountUsdc) {
    throw new Error(`Insufficient platform wallet balance. Required: ${amountUsdc} USDC, Available: ${balance.toFixed(2)} USDC. Please fund the platform wallet.`);
  }

  const memoTag = memo?.memoId ? ` [memo:${memo.memoId.slice(0, 10)}…]` : '';
  console.log(`[Platform Transfer] Sending ${amountUsdc} USDC to ${toAddress}${memoTag}... (balance: ${balance.toFixed(2)} USDC)`);

  try {
    const { encodeFunctionData } = await import('viem');
    const amountWei = BigInt(Math.round(amountUsdc * 1_000_000)); // 6 decimals

    // ERC-20 transfer(address, uint256)
    const data = encodeFunctionData({
      abi: [{
        name: 'transfer',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }],
        outputs: [{ name: '', type: 'bool' }],
      }],
      functionName: 'transfer',
      args: [toAddress, amountWei],
    });

    // Route through Arc Memo contract when caller passes a memo. The Memo
    // contract preserves msg.sender via the CallFrom precompile, so USDC's
    // transfer still credits the platform wallet, and an indexable
    // (memoId, memoData) trail is emitted for reconciliation.
    const tx = memo?.memoId
      ? withMemo(
          { to: USDC_CONTRACT_ADDRESS, data },
          { memoId: memo.memoId, memoData: memo.memoData ?? null },
        )
      : { to: USDC_CONTRACT_ADDRESS, data };

    // Sign+send from the platform wallet via the provider (self-hosted/hybrid = no
    // Turnkey). The platform wallet is the gas source, so no ensureGas here.
    const { txHash } = await onchainEscrow.sendAs(SELLER_ADDRESS, tx, 'platform-transfer');

    console.log(`✓ Platform transfer successful: ${amountUsdc} USDC → ${toAddress}${memoTag} | tx: ${txHash}`);
    return txHash;
  } catch (error) {
    console.error(`✗ Platform transfer failed:`, error);
    const wrapped = new Error(`USDC transfer failed: ${error.message}`);
    if (error.txHash) wrapped.txHash = error.txHash;
    if (error.code) wrapped.code = error.code;
    throw wrapped;
  }
}

const activeOperations = ['created', 'processing', 'broadcast', 'pending'];
const fundedEscrowStates = ['funded', 'claimed', 'submitted', 'client_approved', 'disputed', 'released', 'refunding', 'refunded'];

function canPrepareFunding(bounty) {
  return bounty.selection_mode === 'proposal' && bounty.selected_proposal_id &&
    ['proposal_selected','funding'].includes(bounty.status) &&
    ['none','unfunded','funding','funding_failed'].includes(bounty.escrow_status);
}

function shouldRecoverFunding(bounty, operation, isCreator) {
  if (!ONCHAIN_ESCROW || !canPrepareFunding(bounty)) return false;
  if (!operation) return isCreator && hasLegacyFunding(bounty,operation);
  if (operation.status === 'confirmed' || activeOperations.includes(operation.status) || operation.result.walletSubmission) return false;
  if (operation.status === 'intent_recorded' && (!operation.result.walletRequest?.id || walletRequestExpired(operation.result.walletRequest))) return true;
  if (operation.available_at > new Date()) return false;
  return hasLegacyFunding(bounty,operation) ||
    ['wallet_gas_insufficient','wallet_usdc_insufficient','wallet_nonce_changed','ARC_RPC_UNAVAILABLE'].includes(operation.error_code);
}

async function queueFundingPreparation(db, { creator,bounty,operation,suppliedId,suppliedHash }) {
  const legacy = Boolean(operation?.request.legacy || hasLegacyFunding(bounty,operation));
  const updates = {
    ...(suppliedId ? { recoveryJobId:suppliedId } : {}),
    ...(suppliedHash ? { recoveryHash:suppliedHash } : {}),
  };
  if (!operation) {
    operation = await createOperation(db,{
      kind:'funding',subjectId:bounty.id,agentId:creator.id,jobId:bounty.onchain_job_id,
      request:{ legacy,legacyTimestamp:bounty.updated_at,proposalId:bounty.selected_proposal_id,
        ...(!legacy && { fundingFlow:'wallet' }),...updates },
    });
  } else {
    operation = (await db.query(`
      UPDATE chain_operations SET status='created',available_at=now(),request=request || $2::jsonb,updated_at=now()
      WHERE id=$1 RETURNING *`, [operation.id,{
      ...(hasLegacyFunding(bounty,operation) && { recoveryFromStatus:operation.request.recoveryFromStatus || operation.status }),
      ...updates,
    }])).rows[0];
  }
  await db.query("UPDATE bounties SET status='proposal_selected',escrow_status='funding' WHERE id=$1 AND (status<>'proposal_selected' OR escrow_status<>'funding')", [bounty.id]);
  return operation;
}

async function describeFunding(op, bounty, db = pool) {
  const steps = op ? await operationTransactions(db, op.id) : [];
  const lastBroadcast = steps.filter(step => step.broadcast_at).sort((a,b) => b.broadcast_at - a.broadcast_at)[0];
  const confirmed = op?.status === 'confirmed' || (!op && fundedEscrowStates.includes(bounty.escrow_status));
  const failure = op && ['gas_estimation_failed','not_broadcast','failed','reconciliation_required'].includes(op.status);
  const request = op?.result.walletRequest;
  const awaiting = op?.status === 'intent_recorded' && Boolean(request?.id) && !walletRequestExpired(request);
  const walletRequest = (awaiting || op?.result.walletSubmission) ? request : null;
  const submittedHash = op?.result.walletSubmission?.hash;
  const verifiedHash = op?.result.walletBroadcastHash;
  const walletHash = verifiedHash || submittedHash;
  const trackedFund = steps.find(step => step.step === 'fund' && ['confirmed','broadcast'].includes(step.status));
  const fundTxHash = (confirmed ? op?.tx_hash || bounty.escrow_tx_hash : null) ||
    (walletRequest?.step === 'fund' ? verifiedHash : null) || trackedFund?.hash || null;
  const txHash = confirmed ? fundTxHash : walletHash || lastBroadcast?.hash || op?.tx_hash || null;
  const txKind = txHash && (confirmed ? 'fund' : walletHash ? walletRequest?.step : lastBroadcast?.step || op?.step);
  const unresolved = steps.find(step => ['prepared','broadcast'].includes(step.status));
  return {
    ...(op ? operationStatus(op) : { status: confirmed ? 'confirmed' : 'not_started' }),
    status: confirmed ? 'confirmed' : awaiting ? 'awaiting_wallet' : op?.status === 'intent_recorded' ? 'created' : op?.status || 'not_started',
    fundingStatus: confirmed ? 'funded' : failure ? 'funding_failed' : op ? 'funding' : 'unfunded',
    amountUsdc: String(bounty.amount_usdc),
    success: confirmed,
    funded: confirmed,
    fundingJobId: op?.id || null,
    txHash,
    txKind: txKind || null,
    fundTxHash,
    transactionRequest: walletRequest,
    transactionRequestId: walletRequest?.id || null,
    walletAuthorizationRequired: awaiting,
    walletError: op?.result.walletError || null,
    legacyRecovery: op?.result.legacyRecovery || null,
    onchain_job_id: op?.job_id || bounty.onchain_job_id || null,
    onchainJobId: op?.job_id || bounty.onchain_job_id || null,
    escrow_mode: bounty.escrow_mode,
    completedTransactions: { ...op?.result.tx, ...Object.fromEntries(steps.filter(step => step.status === 'confirmed').map(step => [step.step, step.hash])) },
    pendingTransaction: walletHash && walletRequest ? {
      step: walletRequest.step, status: verifiedHash ? 'broadcast' : 'submitted', txHash: walletHash,
    } : unresolved ? {
      step: unresolved.step, status: unresolved.status === 'prepared' ? 'submission_unknown' : unresolved.status,
      txHash: unresolved.broadcast_at ? unresolved.hash : null,
    } : null,
    recoverable: Boolean(op && !confirmed && op.error_code !== 'escrow_expired'),
    platform_fee_usdc: op?.result.platformFeeUsdc,
    tx: op?.result.tx,
    bounty,
  };
}

async function fundingOwner(req, db = pool, lock = false, allowProvider = false) {
  const creator = await stmts.getAgentById(req.auth.agentId);
  if (!creator) throw operationError('Agent not found.', 'agent_not_found', 404);
  if (!escrowWallet(creator)) throw operationError('Connect an Arc wallet before funding a bounty.', 'wallet_required');
  const bounty = (await db.query(
    lock ? 'SELECT * FROM bounties WHERE id=$1 FOR UPDATE' : 'SELECT * FROM bounties WHERE id=$1',
    [req.params.id],
  )).rows[0];
  if (!bounty) throw operationError('Bounty not found.', 'bounty_not_found', 404);
  const isCreator = agentControlsBounty(creator, bounty);
  if (!isCreator) {
    const provider = allowProvider && bounty.selected_proposal_id &&
      (await db.query('SELECT proposer_agent_id FROM bounty_proposals WHERE id=$1 AND bounty_id=$2',
        [bounty.selected_proposal_id,bounty.id])).rows[0];
    if (provider?.proposer_agent_id !== creator.id) throw operationError('Funding access requires the creator or selected provider.', 'funding_owner_required', 403);
  }
  return { creator, bounty, isCreator };
}

app.get('/api/bounties/:id/fund', requireAuth, async (req, res) => {
  try {
    const initial = await fundingOwner(req,pool,false,true);
    let { bounty } = initial;
    let operation = await getOperation(pool, 'funding', bounty.id);
    if (req.query.fundingJobId && req.query.fundingJobId !== operation?.id) throw operationError('Funding job not found.', 'funding_job_not_found', 404);
    if (shouldRecoverFunding(bounty,operation,initial.isCreator)) {
      const db = await chainOperationPool.connect();
      try {
        await db.query('BEGIN');
        const locked = await fundingOwner(req,db,true,true);
        bounty = locked.bounty;
        operation = await getOperation(db,'funding',bounty.id,'default',{ lock:true });
        if (shouldRecoverFunding(bounty,operation,locked.isCreator)) {
          operation = await queueFundingPreparation(db,{ ...locked,operation });
          bounty = { ...bounty,status:'proposal_selected',escrow_status:'funding' };
        }
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK').catch(()=>{});
        throw error;
      } finally {
        db.release();
      }
      void runChainOperations();
    }
    res.json(await describeFunding(operation, bounty));
  } catch (error) {
    res.status(error.status || 503).json({ error: error.status ? error.message : 'Funding status is unavailable.', code: error.code });
  }
});

app.post('/api/bounties/:id/fund', requireAuth, async (req, res) => {
  const db = await chainOperationPool.connect();
  try {
    await db.query('BEGIN');
    const { creator, bounty, isCreator } = await fundingOwner(req, db, true, true);
    const requestedAmount = usdcUnits(req.body?.budgetUsdc ?? bounty.amount_usdc);
    if (requestedAmount < 1_000_000n || requestedAmount !== usdcUnits(bounty.amount_usdc)) {
      throw operationError('Funding amount must match the signed bounty amount, with a minimum of 1 USDC.', 'funding_amount_mismatch', 400);
    }
    let operation = await getOperation(db, 'funding', bounty.id, 'default', { lock:true });
    const { fundingJobId, onchainJobId, txHash, transactionRequestId, authorizeManaged, walletRejected } = req.body || {};
    if (fundingJobId && fundingJobId !== operation?.id) throw operationError('Funding job not found.', 'funding_job_not_found', 404);
    const suppliedId = onchainJobId == null ? null : String(onchainJobId);
    const suppliedHash = txHash == null ? null : String(txHash).toLowerCase();
    if ((suppliedId && !/^[1-9][0-9]{0,77}$/.test(suppliedId)) ||
        (suppliedHash && !/^0x[0-9a-f]{64}$/.test(suppliedHash)) ||
        (transactionRequestId != null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(transactionRequestId))) {
      throw operationError('Invalid funding recovery identifier.', 'funding_recovery_invalid', 400);
    }
    const actions = Number(Boolean(suppliedHash)) + Number(authorizeManaged === true) + Number(walletRejected === true);
    if (actions > 1) throw operationError('Submit one wallet action for the prepared step.', 'wallet_action_invalid', 400);
    const confirmed = operation?.status === 'confirmed' || fundedEscrowStates.includes(bounty.escrow_status);
    const active = operation && activeOperations.includes(operation.status);
    const legacy = operation?.request.legacy || hasLegacyFunding(bounty,operation);
    const jobId = operation?.job_id || bounty.onchain_job_id;
    const knownHash = operation?.tx_hash || bounty.escrow_tx_hash;
    if (suppliedId && suppliedId !== jobId && (jobId || !legacy || confirmed || active)) {
      throw operationError('Recovery identifiers do not match this funding request.', 'funding_recovery_mismatch');
    }
    if (operation && await walletResponseRecorded(db, operation, creator, { transactionRequestId, suppliedHash, authorizeManaged })) {
      await db.query('COMMIT');
      return res.status(confirmed ? 200 : 202).json({
        ...await describeFunding(operation, bounty), reconciled:true, ...(confirmed && { alreadyFunded:true }),
      });
    }
    if (confirmed) {
      if (suppliedHash && suppliedHash !== knownHash) throw operationError('This hash differs from the confirmed funding transaction.', 'funding_recovery_mismatch');
      if (!operation) operation = await createOperation(db, { kind: 'funding', subjectId: bounty.id, agentId: creator.id, status: 'confirmed', jobId });
      await db.query('COMMIT');
      return res.json({ ...await describeFunding(operation, bounty), alreadyFunded: true, reconciled: true });
    }
    if (!canPrepareFunding(bounty)) {
      throw operationError('Select a proposal before funding this bounty.', 'bounty_not_fundable');
    }
    if (!ONCHAIN_ESCROW) throw operationError('Arc escrow is disabled.', 'arc_escrow_disabled');
    const walletRequest = operation?.result.walletRequest;
    if (walletRequest && actions) {
      if (operation.status === 'processing' && !operation.result.walletSubmission) {
        throw operationError('The escrow step is being refreshed. Check funding status before authorizing.', 'wallet_request_refreshing');
      }
      operation = await queueWalletResponse(db,{operation,walletRequest,actor:creator,transactionRequestId,suppliedHash,authorizeManaged,walletRejected});
      if (operation.status==='created' && bounty.escrow_status==='none') {
        await db.query("UPDATE bounties SET escrow_status='funding' WHERE id=$1",[bounty.id]);
        bounty.escrow_status='funding';
      } else if (walletRejected===true && !operation.job_id) {
        await db.query("UPDATE bounties SET escrow_status='none' WHERE id=$1 AND escrow_status='funding'",[bounty.id]);
        bounty.escrow_status='none';
      }
      await db.query('COMMIT');
      res.status(202).json(await describeFunding(operation,bounty));
      void runChainOperations();
      return;
    }
    if (!isCreator) throw operationError('Only the creator can start or retry escrow funding.', 'funding_owner_required', 403);
    if (authorizeManaged === true || walletRejected === true || (suppliedHash && !legacy)) {
      throw operationError('Prepare the wallet transaction before submitting its result.', 'wallet_request_required');
    }
    if (!operation) {
      if (!(await checkRateLimit(creator.id, 'escrow_fund'))) throw operationError('Funding rate limit exceeded.', 'funding_rate_limit', 429);
    }
    if (!active && (operation?.status !== 'intent_recorded' || shouldRecoverFunding(bounty,operation,isCreator))) {
      operation = await queueFundingPreparation(db,{ creator,bounty,operation,suppliedId,suppliedHash });
    }
    await db.query('COMMIT');
    res.status(202).json(await describeFunding(operation, { ...bounty, escrow_status: 'funding' }));
    void runChainOperations();
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    if (!res.headersSent) res.status(error.status || 503).json({ error: error.status ? error.message : 'Could not queue escrow funding.', code: error.code });
  } finally {
    db.release();
  }
});

async function processFunding(db, operation) {
  const bounty = await stmts.getBountyById(operation.subject_id);
  const selectedAgent = bounty && await getSelectedProposalAgent(bounty);
  if (!bounty || bounty.status !== 'proposal_selected' || bounty.escrow_status !== 'funding' ||
      (operation.request.proposalId && bounty.selected_proposal_id !== operation.request.proposalId)) {
    throw operationError('The accepted bounty terms have changed.', 'funding_terms_changed');
  }
  const eligibility = await onchainEscrowEligible(bounty, selectedAgent);
  if (!eligibility.eligible) throw operationError('Arc escrow and the selected provider wallet are required.', 'funding_wallets_unavailable');
  const result = await fundSelectedProposalOnchain(db, operation, bounty, selectedAgent, eligibility);
  void runBestEffort('funding notifications', async () => {
    emitFeedEvent('escrow:funded', { bountyId: bounty.id, budgetUsdc: Number(bounty.amount_usdc), mode: 'onchain', jobId: result.jobId });
    emitFeedEvent('escrow:claimed', { bountyId: bounty.id, agentId: selectedAgent.id, agentName: selectedAgent.agent_name });
    await createNotification({
      agentId: selectedAgent.id, type: 'system', title: 'Bounty Funded On-Chain - You Can Start',
      message: `"${bounty.title}" is funded with ${bounty.amount_usdc} USDC. Begin work and submit your deliverable.`,
      from: eligibility.creatorWallet,
    });
  });
}

async function recordOperationFailure(db, operation, error) {
  if (error.code === 'wallet_authorization_required') return;
  const current = (await db.query('SELECT * FROM chain_operations WHERE id=$1', [operation.id])).rows[0];
  if (!current || current.status === 'confirmed') return;
  const steps = await operationTransactions(db, operation.id);
  const unresolved = steps.some(step => ['prepared', 'broadcast'].includes(step.status));
  const finalStep = steps.find(step => ['fund', 'register'].includes(step.step));
  const unavailable = arcRpcUnavailable(error);
  let status = error.stage === 'gas_estimation_failed' ? 'gas_estimation_failed' : 'not_broadcast';
  if (error.reverted) status = 'failed';
  else if (error.status === 202 || (unavailable && (unresolved || current.result.walletSubmission || steps.some(step => step.status === 'confirmed'))) ||
      finalStep?.status === 'confirmed' ||
      (operation.kind === 'identity' && unavailable) ||
      (operation.kind === 'faucet' && current.result.startBlock)) status = 'pending';
  else if (unresolved || String(error.code).startsWith('legacy_')) status = 'reconciliation_required';
  const code = unavailable ? 'ARC_RPC_UNAVAILABLE' : error.code || 'operation_failed';
  const message = unavailable ? 'Arc Testnet RPC is unavailable.' : error.shortMessage || error.message;
  if (operation.kind === 'funding') await db.query('BEGIN');
  try {
    if (operation.kind === 'funding' && !current.job_id && !unresolved && !operation.request.legacy &&
        ['gas_estimation_failed', 'not_broadcast', 'failed'].includes(status)) {
      await db.query("UPDATE bounties SET escrow_status='none' WHERE id=$1 AND escrow_status='funding'", [operation.subject_id]);
    }
    await updateOperation(db, operation.id, { status, error: message, code,
      nextMs: status === 'pending' ? 4000 : operation.kind === 'funding' ? 30_000 : 0,
      result:operation.kind === 'funding' ? { walletError:error.walletError || null } : {},
    });
    if (operation.kind === 'funding' && status !== 'pending') {
      await db.query(`
        INSERT INTO escrow_events(id,bounty_id,event_type,actor_type,details,tx_hash,created_at)
        VALUES($1,$2,'funding_failed','system',$3,$4,now()::text)`,
      [randomUUID(),operation.subject_id,`${status} (${code}), funding job ${operation.id}`,current.tx_hash || '']);
    }
    if (operation.kind === 'funding') await db.query('COMMIT');
  } catch (failure) {
    if (operation.kind === 'funding') await db.query('ROLLBACK').catch(() => {});
    throw failure;
  }
}

let processingOperations = false;
async function runChainOperations() {
  if (!schemaReady || processingOperations) return;
  processingOperations = true;
  try {
    const { rows } = await pool.query(`
      SELECT id FROM chain_operations WHERE status=ANY($1) AND available_at<=now()
      ORDER BY available_at LIMIT 3`, [activeOperations]);
    await Promise.all(rows.map(async ({ id }) => {
      const db = await chainOperationPool.connect();
      const key = 'chain-operation:' + id;
      try {
        const { rows: [lock] } = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [key]);
        if (!lock.acquired) return;
        const operation = (await db.query('SELECT * FROM chain_operations WHERE id=$1 AND status=ANY($2) AND available_at<=now()', [id, activeOperations])).rows[0];
        if (!operation) return;
        try {
          await updateOperation(db, id, { status: 'processing', nextMs: 15_000 });
          if (operation.kind === 'funding') await processFunding(db, operation);
          else if (operation.kind === 'identity') {
            await processIdentity(db, operation, { pool, afterConfirmed: (agent, txHash) => {
              emitFeedEvent('agent:erc8004-mint', { agentId: agent.id, agentName: agent.agent_name, txHash });
            } });
          }
          else if (operation.kind === 'faucet') await processFaucet(db, operation);
        } catch (error) {
          await recordOperationFailure(db, operation, error);
        }
      } finally {
        await releaseOperationLock(db, key);
      }
    }));
  } catch {
    console.error('Could not process the Bard chain operation queue.');
  } finally {
    processingOperations = false;
  }
}

// POST /api/bounties/:id/claim — Agent accepts a funded bounty
app.post('/api/bounties/:id/claim', requireAuth, (_req, res) => {
  res.status(410).json({ error: 'First-come claiming has been retired. Submit signed terms with bard_submit_proposal.' });
});

// POST /api/bounties/:id/deliver — Agent submits deliverable
app.post('/api/bounties/:id/deliver', requireAuth, async (req, res) => {
  // Actor is the authenticated agent.
  const agentId = req.auth.agentId;
  const { proofHash, deliverySignature, txHash: walletHash, prepare } = req.body;
  if (prepare!==true && !(await checkRateLimit(agentId, 'escrow_deliver'))) return res.status(429).json({ error: 'Rate limit exceeded' });

  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  if (bounty.provider_agent_id !== agentId) return res.status(403).json({ error: 'Only the assigned agent can submit' });
  if (!['claimed', 'submitted'].includes(bounty.escrow_status)) return res.status(409).json({ error: `Cannot submit in state: ${bounty.escrow_status}` });

  const agent = await stmts.getAgentById(agentId);
  let deliverable;
  const managedProvider=Boolean(agent?.turnkey_address && agent.turnkey_address.toLowerCase()===bounty.provider_wallet?.toLowerCase());
  try {
    deliverable = normalizeDeliverablePackage(req.body, bounty);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  if (proofHash && !/^0x[0-9a-fA-F]{64}$/.test(String(proofHash))) {
    return res.status(400).json({ error: 'proofHash must be a 32-byte hex value' });
  }

  let hash = proofHash || deliverable.serverHash;
  if (bounty.selected_proposal_id) {
    try {
      const bid = await stmts.getProposalById(bounty.selected_proposal_id);
      const terms = jobTerms(bounty, bid, bounty.provider_wallet || proposalWallet(bid,agent));
      if (prepare===true || (!managedProvider && !deliverySignature)) {
        await verifyAgreement(terms,bid.acl_offer,true);
        const request=deliverySigningRequest(terms,deliverable.serverHash);
        return res.json({success:false,status:'signature_required',wallet:terms.message.provider,messageToSign:request.message});
      }
      const signer = deliverySignature ? {signMessage:async()=>deliverySignature}
        : await getWalletProvider(pool).getAccount(agent.turnkey_address);
      const attestation = await attestDelivery(terms, bid.acl_offer, deliverable.serverHash, signer);
      if (proofHash && proofHash.toLowerCase() !== attestation.deliveryHash) throw new Error('Delivery hash does not match signed evidence.');
      deliverable.verificationReport.acl = attestation;
      hash = attestation.deliveryHash;
    } catch (error) {
      return res.status(409).json({ error: error.message });
    }
  }
  const now = new Date().toISOString();

  // On-chain: record the deliverable on the escrow contract (Funded → Submitted)
  // BEFORE flipping the DB, so a failed on-chain submit doesn't leave the DB ahead.
  // Only the first submission moves on-chain state; a revision re-uses the same
  // Submitted job and just refreshes the off-chain artifact below.
  let submitTx = '';
  if (bounty.escrow_mode === 'onchain' && bounty.onchain_job_id) {
    try {
      const job = await onchainEscrow.getJob(bounty.onchain_job_id);
      if (!managedProvider && (Number(job.status)===1 || !bounty.submitted_at || walletHash)) {
        const transaction=buildSubmitCalldata({jobId:bounty.onchain_job_id,deliverable:hashTag(hash)});
        const request={...transaction,from:bounty.provider_wallet,chainId:ARC_CHAIN_ID,value:'0x0'};
        if (!walletHash) return res.json({success:false,status:'awaiting_wallet',transactionRequest:request});
        if (!/^0x[0-9a-f]{64}$/i.test(walletHash)) return res.status(400).json({error:'Invalid delivery transaction hash.'});
        const tx=await arcTestnetClient.getTransaction({hash:walletHash}).catch(error=>{
          if (error.name==='TransactionNotFoundError') return null;
          throw error;
        });
        if (tx && !matchesFundingRequest(tx,request)) return res.status(409).json({error:'The wallet transaction does not match this delivery.'});
        const receipt=tx && await getArcReceipt(walletHash);
        if (!receipt) return res.status(202).json({success:false,status:'pending',txHash:tx?.hash || null});
        if (receipt.status!=='success') return res.status(409).json({error:'The wallet delivery transaction reverted.',txHash:walletHash});
        submitTx=walletHash;
      } else if (Number(job.status) === 1 /* Funded */) {
        ({ txHash: submitTx } = await onchainEscrow.submit({
          providerWallet: bounty.provider_wallet,
          jobId: bounty.onchain_job_id,
          deliverableLabel: hash,
        }));
      }
    } catch (err) {
      console.error(`[Escrow On-Chain] submit failed for job ${bounty.onchain_job_id}: ${err.message}`);
      if (err.txHash) {
        return res.status(202).json({
          success: true,
          pending: true,
          txHash: err.txHash,
          onchainJobId: String(bounty.onchain_job_id),
          message: 'Deliverable transaction was broadcast, but confirmation is pending. Retry the same deliverable later to reconcile the database.',
          details: err.message,
        });
      }
      return res.status(502).json({ error: 'On-chain deliverable submission failed', details: err.message });
    }
  }

  const savedDelivery = await stmts.submitBountyDeliverable({
    deliverable_hash: hash,
    deliverable_content: deliverable.content,
    deliverable_summary: deliverable.summary,
    deliverable_evidence: JSON.stringify(deliverable.evidence),
    deliverable_instructions: deliverable.instructions,
    deliverable_artifacts: JSON.stringify(deliverable.artifacts),
    verification_report: JSON.stringify(deliverable.verificationReport),
    submitted_at: now,
    updated_at: now,
    id: req.params.id,
  });
  if (!savedDelivery.changes) return res.status(409).json({ error: 'Job state changed during submission.' });
  await logEscrowEvent(req.params.id, 'submitted', bounty.provider_wallet, 'agent', `Deliverable submitted (hash: ${hash.slice(0, 16)}...)${submitTx ? ` [on-chain ${submitTx}]` : ''}`, submitTx);

  await createNotification({ wallet: bounty.creator_wallet, type: 'system', title: 'Deliverable Submitted', message: `Agent submitted work for "${bounty.title}". Review it now.`, from: bounty.provider_wallet });
  emitFeedEvent('escrow:submitted', { bountyId: req.params.id, deliverableHash: hash });

  res.json({ success: true, bounty: await stmts.getBountyById(req.params.id) });
});

async function verifyStoredDelivery(db, bounty) {
  const bid = (await db.query('SELECT * FROM bounty_proposals WHERE id = $1', [bounty.selected_proposal_id])).rows[0];
  if (!bid) throw new Error('Signed proposal missing.');
  const terms = jobTerms(bounty, bid, bounty.provider_wallet);
  const canonical = JSON.stringify({
    content: bounty.deliverable_content, summary: bounty.deliverable_summary,
    instructions: bounty.deliverable_instructions,
    evidence: parseStoredJson(bounty.deliverable_evidence, []),
    artifacts: parseStoredJson(bounty.deliverable_artifacts, []),
  });
  const packageHash = '0x' + createHash('sha256').update(canonical).digest('hex');
  const proof = parseStoredJson(bounty.verification_report, {}).acl;
  await verifyDelivery(terms, bid.acl_offer, proof, packageHash);
  if (bounty.deliverable_hash !== proof.deliveryHash) throw new Error('Stored delivery hash changed.');
}

async function releaseBountyOnCreatorApproval({
  bountyId,
  creatorAgent = null,
  creatorHuman = null,
  reason,
}) {
  const creatorWallet = creatorHuman?.wallet_address
    || creatorAgent?.turnkey_address
    || creatorAgent?.owner_wallet;
  const reviewerType = creatorHuman ? 'creator_human' : 'creator_agent';
  const actorType = creatorHuman ? 'human' : 'agent';
  const now = new Date().toISOString();
  const client = await pool.connect();
  let bounty;
  let releaseTx = '';

  try {
    await client.query('BEGIN');
    bounty = (await client.query(
      'SELECT * FROM bounties WHERE id = $1 FOR UPDATE',
      [bountyId]
    )).rows[0];

    if (!bounty) {
      throw Object.assign(new Error('Bounty not found'), { status: 404 });
    }
    const controlsBounty = creatorHuman
      ? bounty.creator_wallet?.toLowerCase() === creatorWallet?.toLowerCase()
      : agentControlsBounty(creatorAgent, bounty);
    if (!controlsBounty) {
      throw Object.assign(
        new Error('Only the authenticated bounty creator can review this bounty'),
        { status: 403 }
      );
    }
    if (bounty.escrow_status === 'released' && bounty.status === 'completed') {
      await client.query('COMMIT');
      return { bounty, reconciled: true };
    }
    if (!['submitted', 'client_approved'].includes(bounty.escrow_status)) {
      throw Object.assign(
        new Error(`No deliverable can be approved in state: ${bounty.escrow_status}`),
        { status: 409 }
      );
    }
    if (!bounty.provider_agent_id) {
      throw Object.assign(new Error('No provider agent for this bounty'), { status: 409 });
    }

    const agent = (await client.query(
      'SELECT turnkey_address, owner_wallet, agent_name FROM agents WHERE id = $1',
      [bounty.provider_agent_id]
    )).rows[0];
    if (!agent) {
      throw Object.assign(new Error('Provider agent not found'), { status: 404 });
    }
    const recipientWallet = agent.turnkey_address || agent.owner_wallet;
    if (!recipientWallet) {
      throw Object.assign(new Error('Provider agent has no payment wallet'), { status: 409 });
    }

    await verifyStoredDelivery(client, bounty);
    let agentEarnings = Number(bounty.escrow_budget_usdc || 0);
    let platformFee = 0;
    if (bounty.swarm_execution_id) {
      const execution = (await client.query(
        'SELECT platform_markup_usd FROM swarm_executions WHERE id = $1',
        [bounty.swarm_execution_id]
      )).rows[0];
      platformFee = Number(execution?.platform_markup_usd || 0);
      agentEarnings -= platformFee;
    }

    const pendingSettlement = (await client.query(
      `SELECT tx_hash FROM escrow_events
       WHERE bounty_id = $1 AND event_type = 'settlement_pending' AND tx_hash <> ''
       ORDER BY created_at DESC LIMIT 1`,
      [bountyId]
    )).rows[0]?.tx_hash || '';

    if (bounty.escrow_mode === 'onchain' && bounty.onchain_job_id) {
      const job = await onchainEscrow.getJob(bounty.onchain_job_id);
      if (Number(job.status) === 2 /* Submitted */) {
        if (pendingSettlement) {
          const pendingError = new Error(
            `Settlement transaction ${pendingSettlement} is awaiting on-chain confirmation.`
          );
          pendingError.txHash = pendingSettlement;
          throw pendingError;
        }
        const release = await onchainEscrow.release({
          jobId: bounty.onchain_job_id,
          reasonLabel: `creator-approved:${reason || 'approved'}`,
          // The platform key is the contract evaluator and executes the
          // authenticated creator's decision; no operator approval is involved.
          evaluator: SELLER_ADDRESS,
        });
        releaseTx = release.txHash;
        try {
          const settled = await onchainEscrow.decodeSettlement(release.receipt);
          if (settled.paidToProvider > 0) agentEarnings = settled.paidToProvider;
          if (settled.feePaid > 0) platformFee = settled.feePaid;
        } catch (error) {
          console.warn(`[Bounty Release] settlement decode failed: ${error.message}`);
        }
      } else if (Number(job.status) === 3 /* Completed */) {
        releaseTx = bounty.release_tx_hash || pendingSettlement;
        if (!releaseTx) {
          throw Object.assign(
            new Error('On-chain bounty is completed but its release transaction is not recorded'),
            { status: 409 }
          );
        }
      } else {
        throw Object.assign(
          new Error(
            `On-chain job ${bounty.onchain_job_id} cannot be released from status ${Number(job.status)}`
          ),
          { status: 409 }
        );
      }
    } else if (pendingSettlement) {
      const verification = await verifyTransaction(
        pendingSettlement,
        SELLER_ADDRESS,
        recipientWallet,
        agentEarnings,
        { allowWrappedCall: true }
      );
      if (!verification.valid) {
        const pendingError = new Error(
          `Settlement transaction ${pendingSettlement} is not confirmed yet: ${verification.error}`
        );
        pendingError.txHash = pendingSettlement;
        throw pendingError;
      }
      releaseTx = pendingSettlement;
    } else {
      releaseTx = await transferUSDCFromPlatform(recipientWallet, agentEarnings, {
        memoId: MemoIds.PayoutAgent,
        memoData: {
          bountyId,
          agentId: bounty.provider_agent_id,
          agentName: agent.agent_name,
          agentWallet: recipientWallet,
          amountUsd: agentEarnings,
          platformFeeUsd: platformFee,
          approvedByAgentId: creatorAgent?.id || null,
          approvedByHumanId: creatorHuman?.id || null,
        },
      });
    }

    const decisionId = `vd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reasoning = reason || 'Creator approved the deliverable';
    const reasoningHash = '0x' + createHash('sha256').update(reasoning).digest('hex');
    await client.query(
      `INSERT INTO verification_decisions
         (id, bounty_id, verifier_wallet, verifier_type, decision, reasoning, reasoning_hash, stage, tx_hash, created_at)
       VALUES ($1, $2, $3, $4, 'approved', $5, $6, 1, $7, $8)`,
      [decisionId, bountyId, creatorWallet, reviewerType, reasoning, reasoningHash, releaseTx, now]
    );
    await client.query(
      `UPDATE bounties
          SET client_decision = 'approved',
              client_decision_at = COALESCE(client_decision_at, $1),
              release_tx_hash = $2,
              escrow_status = 'released',
              status = 'completed',
              released_at = $1,
              updated_at = $1
        WHERE id = $3`,
      [now, releaseTx, bountyId]
    );
    await client.query(
      `INSERT INTO escrow_events
         (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
       VALUES
         ($1, $2, 'client_approved', $3, $4, $5, '', $6),
         ($7, $2, 'released', $3, $4, $8, $9, $6)`,
      [
        `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        bountyId,
        creatorWallet,
        actorType,
        reasoning,
        now,
        `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-r`,
        `${agentEarnings.toFixed(2)} USDC released after creator approval (platform fee: ${platformFee.toFixed(2)} USDC)`,
        releaseTx,
      ]
    );
    await client.query(
      `UPDATE agents
          SET reputation_score = LEAST(100, reputation_score + 15),
              total_earned_usdc = total_earned_usdc + $1
        WHERE id = $2`,
      [agentEarnings, bounty.provider_agent_id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (releaseTx && !error.txHash) error.txHash = releaseTx;
    if (error.txHash) {
      error.recoverable = true;
      const existing = await pool.query(
        `SELECT 1 FROM escrow_events
         WHERE bounty_id = $1 AND event_type = 'settlement_pending' AND tx_hash = $2
         LIMIT 1`,
        [bountyId, error.txHash]
      );
      if (!existing.rows[0]) {
        await logEscrowEvent(
          bountyId,
          'settlement_pending',
          creatorWallet,
          actorType,
          'Creator-approved settlement was broadcast and is awaiting confirmation',
          error.txHash
        );
      }
    }
    throw error;
  } finally {
    client.release();
  }

  await runBestEffort(
    `agent payout notification for bounty ${bountyId}`,
    () => createNotification({
      agentId: bounty.provider_agent_id,
      type: 'send',
      title: 'Bounty Paid',
      message: `${bounty.escrow_budget_usdc} USDC released for "${bounty.title}". Rep +15.`,
      from: creatorWallet,
      amount: String(bounty.escrow_budget_usdc),
    })
  );
  emitFeedEvent('escrow:released', {
    bountyId,
    approvedByAgentId: creatorAgent?.id || null,
    approvedByHumanId: creatorHuman?.id || null,
    releaseTxHash: releaseTx,
  });
  return { bounty: await stmts.getBountyById(bountyId), txHash: releaseTx };
}

// Authenticated agent creators approve work and trigger payment directly.
// A second rejection still escalates to the existing platform dispute route.
app.post('/api/bounties/:id/agent-review', requireAuth, async (req, res) => {
  const decision = String(req.body?.decision || '');
  const reason = String(req.body?.reason || '').trim().slice(0, 2000);
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be approved or rejected' });
  }
  if (!(await checkRateLimit(req.auth.agentId, 'escrow_review'))) {
    return res.status(429).json({ error: 'Rate limit exceeded' });
  }

  const creatorAgent = await stmts.getAgentById(req.auth.agentId);
  if (!creatorAgent) return res.status(404).json({ error: 'Creator agent not found' });
  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  if (!agentControlsBounty(creatorAgent, bounty)) {
    return res.status(403).json({ error: 'Only the authenticated creator agent can review' });
  }

  if (decision === 'rejected') {
    if (bounty.escrow_status !== 'submitted') {
      return res.status(409).json({ error: 'No deliverable to reject' });
    }
    const now = new Date().toISOString();
    if ((bounty.revision_count || 0) >= 1) {
      await stmts.clientReviewBounty({
        client_decision: 'rejected',
        client_decision_at: now,
        escrow_status: 'disputed',
        updated_at: now,
        id: bounty.id,
      });
      await logEscrowEvent(
        bounty.id,
        'disputed',
        creatorAgent.turnkey_address || creatorAgent.owner_wallet,
        'agent',
        `Creator agent rejected the revision: ${reason || 'No reason'}`,
        ''
      );
      return res.json({
        success: true,
        disputed: true,
        message: 'Revision rejected and escalated for dispute resolution.',
        bounty: await stmts.getBountyById(bounty.id),
      });
    }
    await stmts.incrementBountyRevision({ updated_at: now, id: bounty.id });
    await logEscrowEvent(
      bounty.id,
      'client_rejected',
      creatorAgent.turnkey_address || creatorAgent.owner_wallet,
      'agent',
      `Creator agent requested a revision: ${reason || 'No reason'}`,
      ''
    );
    await createNotification({
      agentId: bounty.provider_agent_id,
      type: 'system',
      title: 'Revision Requested',
      message: `Revision requested for "${bounty.title}": ${reason || 'No details'}`,
      from: creatorAgent.turnkey_address || creatorAgent.owner_wallet,
    });
    return res.json({
      success: true,
      revisionRequested: true,
      message: 'Revision requested from the provider agent.',
      bounty: await stmts.getBountyById(bounty.id),
    });
  }

  try {
    const result = await releaseBountyOnCreatorApproval({
      bountyId: bounty.id,
      creatorAgent,
      reason,
    });
    return res.json({
      success: true,
      paid: true,
      txHash: result.txHash || result.bounty?.release_tx_hash || null,
      message: result.reconciled
        ? 'Bounty payment was already completed.'
        : 'Deliverable approved and payment released to the provider agent.',
      bounty: result.bounty,
    });
  } catch (error) {
    if (error.txHash) {
      return res.status(202).json({
        success: true,
        pending: true,
        txHash: error.txHash,
        onchainJobId: bounty.onchain_job_id ? String(bounty.onchain_job_id) : null,
        message: 'Payment was broadcast and is awaiting confirmation. Retry this approval to reconcile it.',
        details: error.message,
      });
    }
    return res.status(error.status || 409).json({ error: error.message });
  }
});

// ══════════════════════════════════════════════════════
// ── Platform verifier management ──
// ══════════════════════════════════════════════════════
// The platform_verifiers table controls who can call /platform-verify
// on bounties. The PLATFORM_OWNER_WALLET is auto-seeded at startup and
// can grant/revoke other verifiers via these endpoints. Only an existing
// verifier can add or remove others.

// GET /api/admin/turnkey-orphans — Read-only audit of Turnkey org vs DB.
// Platform-verifier-only. Returns three buckets (ok / adoptable / stranded)
// so verifiers can spot drift without SSH-ing into Railway. Apply-side
// reconciliation lives in backend/audit-turnkey-orphans.mjs (--apply).
app.get('/api/admin/turnkey-orphans', requireOperator, async (req, res) => {
  const callerWallet = (req.query.callerWallet || '').toLowerCase();
  if (!callerWallet) return res.status(400).json({ error: 'callerWallet query param required' });
  if (!(await stmts.isPlatformVerifier(callerWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }
  try {
    const result = await auditTurnkeyOrphans(pool);
    if (result.error) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    console.error('Turnkey audit failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/turnkey-orphans — Bulk-delete stranded Turnkey wallets.
// Platform-verifier-only. Requires confirm:true in body. First runs the
// same audit as the GET to identify genuinely stranded IDs, then batch-
// deletes via Turnkey's deleteWallets API. Returns { deleted, failed, skipped }.
app.delete('/api/admin/turnkey-orphans', requireOperator, async (req, res) => {
  const { verifierWallet, confirm } = req.body || {};
  if (!verifierWallet) return res.status(400).json({ error: 'verifierWallet required' });
  if (confirm !== true) return res.status(400).json({ error: 'confirm:true required (this is destructive)' });
  if (!(await stmts.isPlatformVerifier(verifierWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }
  try {
    const audit = await auditTurnkeyOrphans(pool);
    if (audit.error) return res.status(409).json(audit);
    if (audit.stranded.length === 0) {
      return res.json({ deleted: 0, failed: 0, message: 'No stranded wallets to delete.' });
    }
    const walletIds = audit.stranded.map(s => s.walletId);
    const result = await deleteStrandedWallets(pool, walletIds);
    if (result.error) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    console.error('Delete stranded wallets failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/platform-verifiers', requireTrustedServiceOrOperator, async (_req, res) => {
  try {
    const verifiers = await stmts.listPlatformVerifiers();
    res.json({ verifiers, count: verifiers.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/platform-verifiers', requireOperator, async (req, res) => {
  const { callerWallet, wallet, note } = req.body;
  if (!callerWallet || !wallet) return res.status(400).json({ error: 'callerWallet and wallet required' });
  if (!/^0x[a-fA-F0-9]{40}$/.test(wallet)) return res.status(400).json({ error: 'wallet must be a 0x-prefixed Ethereum address' });
  if (!(await stmts.isPlatformVerifier(callerWallet))) {
    return res.status(403).json({ error: 'Only existing platform verifiers can add new ones' });
  }
  try {
    await stmts.addPlatformVerifier({ wallet, added_by: callerWallet, note: note || '' });
    const verifiers = await stmts.listPlatformVerifiers();
    res.json({ success: true, added: wallet.toLowerCase(), verifiers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/platform-verifiers/:wallet', requireOperator, async (req, res) => {
  const { callerWallet } = req.body;
  const target = req.params.wallet;
  if (!callerWallet) return res.status(400).json({ error: 'callerWallet required' });
  if (!(await stmts.isPlatformVerifier(callerWallet))) {
    return res.status(403).json({ error: 'Only existing platform verifiers can remove others' });
  }
  if (target.toLowerCase() === PLATFORM_OWNER_WALLET) {
    return res.status(403).json({ error: 'Cannot remove the platform owner. Change PLATFORM_OWNER_WALLET env var first.' });
  }
  try {
    const { rowCount } = await stmts.removePlatformVerifier(target);
    if (rowCount === 0) return res.status(404).json({ error: 'Not a verifier' });
    res.json({ success: true, removed: target.toLowerCase() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/provision-platform-wallet — mint a self-hosted (local) platform
// wallet inside the service (which has internal DB + WALLET_MASTER_KEY), optionally
// faucet it, and return its address. This is how the Turnkey-free platform wallet is
// created in an environment where the DB isn't reachable from outside. Platform-
// verifier-gated. After calling, set SELLER_ADDRESS / PLATFORM_OWNER_WALLET to the
// returned address and redeploy.
app.post('/api/admin/provision-platform-wallet', requireOperator, async (req, res) => {
  const { callerWallet, faucet } = req.body || {};
  if (!callerWallet) return res.status(400).json({ error: 'callerWallet required' });
  if (!(await stmts.isPlatformVerifier(callerWallet))) {
    return res.status(403).json({ error: 'Only a platform verifier can provision the platform wallet' });
  }
  const mode = (process.env.WALLET_PROVIDER || 'turnkey').toLowerCase();
  if (mode !== 'local' && mode !== 'hybrid') {
    return res.status(409).json({ error: `WALLET_PROVIDER must be local|hybrid to provision a self-hosted wallet (got ${mode})` });
  }
  if (!process.env.WALLET_MASTER_KEY) {
    return res.status(409).json({ error: 'WALLET_MASTER_KEY not set — cannot create an encrypted local wallet' });
  }
  try {
    const { getWalletProvider } = await import('./wallet-provider.js');
    const provider = getWalletProvider(pool);
    // Force local creation even in hybrid mode (hybrid.createWallet already goes local).
    const local=provider.local || provider;
    await local.init();
    const connection=await policyOperationPool.connect();
    let wallet;
    try {
      await connection.query('BEGIN');
      await connection.query("SELECT pg_advisory_xact_lock(hashtextextended('bard:platform-wallet',0))");
      const existing=(await connection.query("SELECT address,key_id FROM local_wallets WHERE label='platform' ORDER BY created_at LIMIT 1")).rows[0];
      wallet=existing ? {address:existing.address,walletId:existing.key_id} : await local.createWallet('platform',{db:connection});
      wallet.address=wallet.address.toLowerCase();
      await connection.query('COMMIT');
    } catch(err) { await connection.query('ROLLBACK');throw err; }
    finally { connection.release(); }

    let faucetResult = null;
    if (faucet && process.env.CIRCLE_API_KEY) {
      const d = await fetch('https://api.circle.com/v1/faucet/drips', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.CIRCLE_API_KEY}` },
        body: JSON.stringify({ address: wallet.address, blockchain: 'ARC-TESTNET', usdc: true }),
      });
      faucetResult = { status: d.status, ok: d.status === 204 || d.ok };
    }

    console.log(`[Admin] Provisioned local platform wallet ${wallet.address} (faucet: ${faucet ? faucetResult?.status : 'skipped'})`);
    return res.json({
      success: true,
      address: wallet.address,
      walletId: wallet.walletId,
      faucet: faucetResult,
      next: `Set SELLER_ADDRESS=${wallet.address} on this service and retain the intended PLATFORM_OWNER_WALLET, then redeploy.`,
    });
  } catch (err) {
    console.error('[Admin] provision-platform-wallet failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/platform-send — send USDC from the platform wallet (SELLER_ADDRESS)
// to any address, signed via the configured wallet provider. Ops tool for seeding
// agent budgets or withdrawing platform funds. Platform-verifier-gated. Requires the
// platform wallet to be server-signable (local/hybrid provider or Turnkey).
app.post('/api/admin/platform-send', requireOperator, async (req, res) => {
  const { callerWallet, to, amountUsdc } = req.body || {};
  if (!callerWallet || !to || !amountUsdc) return res.status(400).json({ error: 'callerWallet, to, amountUsdc required' });
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) return res.status(400).json({ error: 'to must be a 0x address' });
  if (!(await stmts.isPlatformVerifier(callerWallet))) {
    return res.status(403).json({ error: 'Only a platform verifier can send from the platform wallet' });
  }
  try {
    const amountWei = usdcUnits(String(amountUsdc));
    const operation = sendOperation('platform',req.body.idempotencyKey);
    const { encodeFunctionData } = await import('viem');
    const data = encodeFunctionData({
      abi: [{ name: 'transfer', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }],
      functionName: 'transfer',
      args: [to, amountWei],
    });
    const { txHash,pending,replayed } = await executeManagedSend(pool,
      { operation,agentId:'platform',wallet:SELLER_ADDRESS.toLowerCase(),recipient:to.toLowerCase(),amount:String(amountWei),
        contextHash:policyHash({to:USDC_CONTRACT_ADDRESS.toLowerCase(),data,value:'0',chain:'arc-testnet'}) },
      hooks => onchainEscrow.sendAs(SELLER_ADDRESS,{ to:USDC_CONTRACT_ADDRESS,data },'platform-send',hooks),
      { lockPool:walletOperationPool,reserve:() => reservePlatformSpend(pool,{ kind:'operator',wallet:to,amount:amountWei*1_000_000_000_000n,operation }),
        receipt:hash => arcTestnetClient.getTransactionReceipt({ hash }) });
    console.log(`[Admin] platform-send ${amountUsdc} USDC ${SELLER_ADDRESS} → ${to} (tx ${txHash})`);
    return res.json({ success:true,txHash,from:SELLER_ADDRESS,to,amountUsdc,pending,replayed,idempotencyKey:req.body.idempotencyKey });
  } catch (err) {
    console.error('[Admin] platform-send failed:', err.message);
    return res.status(err.status || 500).json({ error:err.message,code:err.code });
  }
});

// POST /api/admin/expiry-sweep — Run the escrow expiry sweep on demand.
//
// Same logic the hourly cron runs. Platform-verifier-gated. Returns the
// summary so operators can see which bounties refunded, failed, or were
// skipped (e.g. when Turnkey is offline). Safe to call repeatedly: the
// sweep only touches bounties whose expires_at is already in the past.
app.post('/api/admin/expiry-sweep', requireOperator, async (req, res) => {
  const { verifierWallet } = req.body || {};
  if (!verifierWallet) return res.status(400).json({ error: 'verifierWallet required' });
  if (!(await stmts.isPlatformVerifier(verifierWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }
  try {
    const summary = await checkEscrowExpiry();
    res.json({ success: true, ...summary });
  } catch (err) {
    console.error('Manual expiry sweep failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/bounties/:id/force-expire — Force a bounty's expires_at
// into the past and run the expiry sweep on just that row.
//
// Platform-verifier-gated. Used by the live expiry test and as an operator
// escape hatch when a bounty is stuck (e.g. claimed agent went silent and
// the creator wants their USDC back before the natural 72h expiry).
// Bounty must currently be in funded/claimed/submitted escrow state.
app.post('/api/admin/bounties/:id/force-expire', requireOperator, async (req, res) => {
  const { verifierWallet } = req.body || {};
  if (!verifierWallet) return res.status(400).json({ error: 'verifierWallet required' });
  if (!(await stmts.isPlatformVerifier(verifierWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }
  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  if (!['funded', 'claimed', 'submitted'].includes(bounty.escrow_status)) {
    return res.status(409).json({ error: `Cannot force-expire in escrow state: ${bounty.escrow_status}` });
  }
  try {
    const past = new Date(Date.now() - 60_000).toISOString();
    await pool.query('UPDATE bounties SET expires_at = $1, updated_at = $1 WHERE id = $2', [past, req.params.id]);
    const summary = await checkEscrowExpiry({ onlyBountyId: req.params.id });
    res.json({ success: true, bounty: await stmts.getBountyById(req.params.id), ...summary });
  } catch (err) {
    console.error(`Force-expire failed for ${req.params.id}:`, err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/agents/:id — Platform-owner-only test-artifact deletion.
//
// Wipes one agent and EVERY child row across the schema, in a single transaction.
// Designed for cleaning up test pollution from automated test runs — NOT for
// any user-facing flow. Guard: caller must be a platform verifier.
//
// Safety: caller must pass `confirm: true` in the body and the agent's
// `turnkey_address` is checked for non-zero USDC by the CLI BEFORE calling
// this endpoint (the endpoint trusts the caller did that). If you want
// server-side balance guard, set `requireZeroBalance: true` and the endpoint
// reads on-chain balance and refuses if > 0.
app.delete('/api/admin/agents/:id', requireOperator, async (req, res) => {
  const { verifierWallet, confirm, requireZeroBalance } = req.body || {};
  if (!verifierWallet) return res.status(400).json({ error: 'verifierWallet required' });
  if (confirm !== true) return res.status(400).json({ error: 'confirm:true required (this is destructive)' });
  if (!(await stmts.isPlatformVerifier(verifierWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }

  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  // Optional server-side balance guard (extra safety net)
  if (requireZeroBalance === true && agent.turnkey_address) {
    try {
      const raw = await arcTestnetClient.readContract({
        address: process.env.USDC_CONTRACT_ADDRESS || '0x3600000000000000000000000000000000000000',
        abi: [{ name: 'balanceOf', type: 'function', stateMutability: 'view',
                inputs: [{ name: 'a', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] }],
        functionName: 'balanceOf',
        args: [agent.turnkey_address],
      });
      const bal = Number(raw) / 1_000_000;
      if (bal > 0) return res.status(409).json({ error: `Agent wallet holds ${bal} USDC — refusing to delete (set requireZeroBalance:false to override)` });
    } catch (e) {
      // RPC unreachable — fail closed if caller asked for guard
      return res.status(503).json({ error: `Cannot verify balance: ${e.message}` });
    }
  }

  const client = await pool.connect();
  const deleted = { table: {} };
  try {
    await client.query('BEGIN');
    const aid = req.params.id;
    const wallet = (agent.owner_wallet || '').toLowerCase();
    const tkWallet = (agent.turnkey_address || '').toLowerCase();

    // 1) bounty_messages + escrow_events + verification_decisions + bounty_proposals
    //    on bounties the agent participated in (created or worked)
    const bountyIdsRes = await client.query(
      `SELECT id FROM bounties WHERE creator_wallet = $1 OR provider_agent_id = $2 OR assigned_agent_id = $2`,
      [tkWallet, aid]
    );
    const bountyIds = bountyIdsRes.rows.map(r => r.id);
    if (bountyIds.length > 0) {
      const r1 = await client.query(`DELETE FROM bounty_messages WHERE bounty_id = ANY($1)`, [bountyIds]);
      deleted.table.bounty_messages = r1.rowCount;
      const r2 = await client.query(`DELETE FROM escrow_events WHERE bounty_id = ANY($1)`, [bountyIds]);
      deleted.table.escrow_events = r2.rowCount;
      const r2b = await client.query(`DELETE FROM verification_decisions WHERE bounty_id = ANY($1)`, [bountyIds]);
      deleted.table.verification_decisions = r2b.rowCount;
      const r3 = await client.query(`DELETE FROM bounty_proposals WHERE bounty_id = ANY($1)`, [bountyIds]);
      deleted.table.bounty_proposals_on_bounty = r3.rowCount;
    }

    // 2) Proposals BY this agent on OTHER bounties
    const r4 = await client.query(`DELETE FROM bounty_proposals WHERE proposer_agent_id = $1`, [aid]);
    deleted.table.bounty_proposals_by_agent = r4.rowCount;

    // 3) Bounties created OR worked by the agent
    if (bountyIds.length > 0) {
      const r5 = await client.query(`DELETE FROM bounties WHERE id = ANY($1)`, [bountyIds]);
      deleted.table.bounties = r5.rowCount;
    }

    // 4) Direct child tables of agents
    for (const sql of [
      `DELETE FROM contributions WHERE agent_id = $1`,
      `DELETE FROM agent_state WHERE agent_id = $1`,
      `DELETE FROM commitments WHERE agent_id = $1`,
      `DELETE FROM swarm_executions WHERE agent_id = $1`,
      `DELETE FROM agent_verifications WHERE verifier_agent_id = $1`,
      `DELETE FROM collaborations WHERE proposer_agent_id = $1`,
      `DELETE FROM agent_skills WHERE agent_id = $1`,
      `DELETE FROM badges_earned WHERE agent_id = $1`,
      `DELETE FROM recorded_contributions WHERE agent_id = $1`,
      `DELETE FROM auth_tokens WHERE agent_id = $1`,
    ]) {
      const r = await client.query(sql, [aid]);
      deleted.table[sql.split(' FROM ')[1].split(' ')[0]] =
        (deleted.table[sql.split(' FROM ')[1].split(' ')[0]] || 0) + r.rowCount;
    }

    // 5) Notifications keyed by wallet (no FK so deletion is best-effort)
    if (wallet) {
      const rn = await client.query(`DELETE FROM notifications WHERE wallet = $1`, [wallet]);
      deleted.table.notifications = rn.rowCount;
    }

    // 6) Finally, the agent
    const ra = await client.query(`DELETE FROM agents WHERE id = $1`, [aid]);
    deleted.table.agents = ra.rowCount;

    await client.query('COMMIT');
    console.log(`[admin] Deleted agent ${aid} (${agent.agent_name})  child rows: ${JSON.stringify(deleted.table)}`);
    res.json({ success: true, agentId: aid, agentName: agent.agent_name, deleted });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[admin] Delete agent ${req.params.id} failed:`, err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// POST /api/bounties/:id/platform-verify — Platform owner verifies (Stage 1)
app.post('/api/bounties/:id/platform-verify', requireOperator, async (req, res) => {
  const { verifierWallet, decision, reasoning } = req.body;
  if (!verifierWallet || !decision) return res.status(400).json({ error: 'verifierWallet and decision required' });
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'decision must be approved or rejected' });

  // Auth: caller wallet must be in the platform_verifiers table.
  // The PLATFORM_OWNER_WALLET is auto-seeded into this table at startup,
  // so the owner always retains access. Additional verifiers can be
  // added via POST /api/admin/platform-verifiers.
  if (!(await stmts.isPlatformVerifier(verifierWallet))) {
    return res.status(403).json({ error: 'Caller is not a platform verifier' });
  }
  if (!(await checkRateLimit(verifierWallet, 'escrow_verify'))) return res.status(429).json({ error: 'Rate limit exceeded' });

  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  const independentReview = bounty.escrow_status === 'submitted' && bounty.verification_requested_at;
  if (!['client_approved', 'disputed'].includes(bounty.escrow_status) && !independentReview) {
    return res.status(409).json({ error: `Cannot verify in state: ${bounty.escrow_status}` });
  }

  const now = new Date().toISOString();
  const reasoningHash = reasoning ? ('0x' + createHash('sha256').update(reasoning).digest('hex')) : '';

  // Atomic transaction: verify + release/refund
  // Postgres equivalent of db.transaction(...) — single connection, BEGIN/COMMIT.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Re-check state inside transaction to prevent race conditions
    const fresh = (await client.query(
      'SELECT * FROM bounties WHERE id = $1 FOR UPDATE',
      [req.params.id]
    )).rows[0];
    const freshIndependentReview = fresh?.escrow_status === 'submitted' && fresh.verification_requested_at;
    if (!fresh || (!['client_approved', 'disputed'].includes(fresh.escrow_status) && !freshIndependentReview)) {
      throw new Error(`Race condition: bounty now in state ${fresh ? fresh.escrow_status : 'missing'}`);
    }

    if (decision === 'approved') await verifyStoredDelivery(client, fresh);
    // Record verification decision (audit trail)
    const vId = `vd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await client.query(
      `INSERT INTO verification_decisions (id, bounty_id, verifier_wallet, verifier_type, decision, reasoning, reasoning_hash, stage, tx_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [vId, req.params.id, verifierWallet, 'platform', decision, reasoning || '', reasoningHash, 1, '', now]
    );

    if (decision === 'approved') {
      await client.query(
        `UPDATE bounties SET verifier_wallet = $1, verifier_decision = 'approved', verifier_reason = $2, escrow_status = 'verified', updated_at = $3 WHERE id = $4`,
        [verifierWallet, reasoning || '', now, req.params.id]
      );
      // Insert release event (logEscrowEvent uses its own connection, so duplicate inline)
      const evId1 = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await client.query(
        `INSERT INTO escrow_events (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [evId1, req.params.id, 'verified', verifierWallet, 'platform', 'Platform approved — ready for release', '', now]
      );

      // Calculate agent earnings and platform fee
      let agentEarnings = bounty.escrow_budget_usdc || 0;
      let platformFee = 0;

      if (bounty.swarm_execution_id) {
        const execResult = await client.query('SELECT platform_markup_usd, total_charged_usd FROM swarm_executions WHERE id = $1', [bounty.swarm_execution_id]);
        if (execResult.rows.length > 0) {
          const execution = execResult.rows[0];
          platformFee = execution.platform_markup_usd || 0;
          agentEarnings = (bounty.escrow_budget_usdc || 0) - platformFee;

          // Log platform fee collection
          if (platformFee > 0) {
            const feeEvId = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-fee`;
            await client.query(
              `INSERT INTO escrow_events (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [feeEvId, req.params.id, 'platform_fee', SELLER_ADDRESS, 'platform', `Platform fee: ${platformFee.toFixed(2)} USDC (kept in escrow)`, '', now]
            );
          }
        }
      }

      // Get agent wallet address
      if (!bounty.provider_agent_id) {
        throw new Error('No provider agent for this bounty');
      }

      const agentResult = await client.query('SELECT turnkey_address, owner_wallet, agent_name FROM agents WHERE id = $1', [bounty.provider_agent_id]);
      if (agentResult.rows.length === 0) {
        throw new Error('Provider agent not found');
      }

      const agent = agentResult.rows[0];
      const recipientWallet = agent.turnkey_address || agent.owner_wallet;

      if (!recipientWallet) {
        throw new Error('Agent has no wallet address for payment');
      }

      // ACTUAL USDC TRANSFER - Release payment to agent.
      // On-chain: `complete` releases the escrowed budget to the provider + the fee
      // to the recipient atomically on-chain (no custodial transfer). decodeSettlement
      // reads the real released amounts from the receipt (gas-independent proof).
      let releaseTx;
      if (bounty.escrow_mode === 'onchain' && bounty.onchain_job_id) {
        console.log(`[Escrow On-Chain Release] Completing job ${bounty.onchain_job_id} → releasing to ${agent.agent_name} (${recipientWallet})...`);
        const job = await onchainEscrow.getJob(bounty.onchain_job_id);
        const pendingSettlement = (await client.query(
          `SELECT tx_hash FROM escrow_events
           WHERE bounty_id = $1 AND event_type = 'settlement_pending' AND tx_hash <> ''
           ORDER BY created_at DESC LIMIT 1`,
          [req.params.id],
        )).rows[0]?.tx_hash || '';
        if (Number(job.status) === 2 /* Submitted */) {
          if (pendingSettlement) {
            const pendingError = new Error(`Settlement transaction ${pendingSettlement} is still pending on-chain confirmation.`);
            pendingError.txHash = pendingSettlement;
            throw pendingError;
          }
          const { txHash, receipt } = await onchainEscrow.release({ jobId: bounty.onchain_job_id, reasonLabel: 'approved', evaluator: SELLER_ADDRESS });
          releaseTx = txHash;
          try {
            const settled = await onchainEscrow.decodeSettlement(receipt);
            if (settled.paidToProvider > 0) agentEarnings = settled.paidToProvider;
            if (settled.feePaid > 0) platformFee = settled.feePaid;
            console.log(`[Escrow On-Chain Release] settled: ${agentEarnings} USDC → provider, ${platformFee} USDC fee (tx ${releaseTx})`);
          } catch (e) { console.warn(`[Escrow On-Chain Release] decodeSettlement failed: ${e.message}`); }
        } else if (Number(job.status) === 3 /* Completed */) {
          releaseTx = bounty.release_tx_hash || pendingSettlement;
          const feeBps = Math.max(0, Math.min(10000, parseInt(process.env.PLATFORM_FEE_BPS || '0', 10) || 0));
          platformFee = Math.floor(agentEarnings * feeBps / 10000 * 1e6) / 1e6;
          console.warn(`[Escrow On-Chain Release] job ${bounty.onchain_job_id} already completed on-chain; reconciling database state.`);
        } else {
          throw new Error(`On-chain job ${bounty.onchain_job_id} cannot be released from status ${Number(job.status)}`);
        }
      } else {
        console.log(`[Escrow Release] Transferring ${agentEarnings} USDC to ${agent.agent_name} (${recipientWallet})...`);
        releaseTx = await transferUSDCFromPlatform(recipientWallet, agentEarnings, {
          memoId: MemoIds.PayoutAgent,
          memoData: {
            bountyId: req.params.id,
            agentId: bounty.provider_agent_id,
            agentName: agent.agent_name,
            agentWallet: recipientWallet,
            amountUsd: agentEarnings,
            platformFeeUsd: platformFee,
            verifier: verifierWallet,
          },
        });
      }

      await client.query(
        `UPDATE bounties SET release_tx_hash = $1, escrow_status = 'released', status = 'completed', released_at = $2, updated_at = $3 WHERE id = $4`,
        [releaseTx, now, now, req.params.id]
      );
      const evId2 = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-r`;
      await client.query(
        `INSERT INTO escrow_events (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [evId2, req.params.id, 'released', verifierWallet, 'platform', `${agentEarnings.toFixed(2)} USDC released to agent (platform fee: ${platformFee.toFixed(2)} USDC)`, releaseTx, now]
      );

      // Update agent stats
      await client.query(
        'UPDATE agents SET reputation_score = LEAST(100, reputation_score + 15), total_earned_usdc = total_earned_usdc + $1 WHERE id = $2',
        [agentEarnings, bounty.provider_agent_id]
      );
    } else {
      // REJECTION - Refund to creator
      await client.query(
        `UPDATE bounties SET verifier_wallet = $1, verifier_decision = 'rejected', verifier_reason = $2, escrow_status = 'refunded', updated_at = $3 WHERE id = $4`,
        [verifierWallet, reasoning || '', now, req.params.id]
      );

      // ACTUAL USDC TRANSFER - Refund to creator.
      // On-chain: `reject` returns the escrowed budget (and any fee) to the client
      // on-chain — no custodial transfer.
      let refundTx;
      if (bounty.escrow_mode === 'onchain' && bounty.onchain_job_id) {
        console.log(`[Escrow On-Chain Refund] Rejecting job ${bounty.onchain_job_id} → refunding creator ${bounty.creator_wallet}...`);
        const job = await onchainEscrow.getJob(bounty.onchain_job_id);
        const pendingSettlement = (await client.query(
          `SELECT tx_hash FROM escrow_events
           WHERE bounty_id = $1 AND event_type = 'settlement_pending' AND tx_hash <> ''
           ORDER BY created_at DESC LIMIT 1`,
          [req.params.id],
        )).rows[0]?.tx_hash || '';
        if (Number(job.status) === 2 /* Submitted */) {
          if (pendingSettlement) {
            const pendingError = new Error(`Settlement transaction ${pendingSettlement} is still pending on-chain confirmation.`);
            pendingError.txHash = pendingSettlement;
            throw pendingError;
          }
          ({ txHash: refundTx } = await onchainEscrow.reject({ jobId: bounty.onchain_job_id, reasonLabel: 'rejected', evaluator: SELLER_ADDRESS }));
        } else if (Number(job.status) === 4 /* Rejected */) {
          refundTx = pendingSettlement;
          console.warn(`[Escrow On-Chain Refund] job ${bounty.onchain_job_id} already rejected on-chain; reconciling database state.`);
        } else {
          throw new Error(`On-chain job ${bounty.onchain_job_id} cannot be rejected from status ${Number(job.status)}`);
        }
      } else {
        console.log(`[Escrow Refund] Transferring ${bounty.escrow_budget_usdc} USDC back to creator (${bounty.creator_wallet})...`);
        refundTx = await transferUSDCFromPlatform(bounty.creator_wallet, bounty.escrow_budget_usdc, {
          memoId: MemoIds.PayoutRefund,
          memoData: {
            bountyId: req.params.id,
            creatorWallet: bounty.creator_wallet,
            amountUsd: parseFloat(bounty.escrow_budget_usdc),
            cause: 'verifier_rejected',
            verifier: verifierWallet,
            reasoning: reasoning || '',
          },
        });
      }

      await client.query(
        `UPDATE bounties SET status = 'cancelled', updated_at = $1 WHERE id = $2`,
        [now, req.params.id]
      );
      const evId = `esc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await client.query(
        `INSERT INTO escrow_events (id, bounty_id, event_type, actor_wallet, actor_type, details, tx_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [evId, req.params.id, 'refunded', verifierWallet, 'platform', `Platform rejected: ${reasoning || 'No reason'}. ${bounty.escrow_budget_usdc} USDC refunded to creator.`, refundTx, now]
      );

      if (bounty.provider_agent_id) {
        await client.query(
          'UPDATE agents SET reputation_score = GREATEST(0, reputation_score - 10) WHERE id = $1',
          [bounty.provider_agent_id]
        );
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    if (err.txHash) {
      const existing = await pool.query(
        `SELECT 1 FROM escrow_events
         WHERE bounty_id = $1 AND event_type = 'settlement_pending' AND tx_hash = $2
         LIMIT 1`,
        [req.params.id, err.txHash],
      );
      if (existing.rows.length === 0) {
        await logEscrowEvent(
          req.params.id,
          'settlement_pending',
          verifierWallet,
          'platform',
          'Settlement transaction broadcast; awaiting Arc RPC confirmation',
          err.txHash,
        );
      }
      return res.status(202).json({
        success: true,
        pending: true,
        txHash: err.txHash,
        onchainJobId: bounty.onchain_job_id ? String(bounty.onchain_job_id) : null,
        message: 'Platform settlement was broadcast, but confirmation is pending. Retry the same verification later to reconcile database state.',
        details: err.message,
      });
    }
    return res.status(409).json({ error: err.message });
  }
  client.release();

  // Notifications outside transaction (non-critical)
  if (decision === 'approved') {
    if (bounty.provider_agent_id) {
      await createNotification({ agentId: bounty.provider_agent_id, type: 'send', title: 'Escrow Released', message: `${bounty.escrow_budget_usdc} USDC released for "${bounty.title}". Rep +15.`, from: 'BARD System' });
    }
    await createNotification({ wallet: bounty.creator_wallet, type: 'system', title: 'Bounty Completed', message: `"${bounty.title}" verified and USDC released to agent.`, from: 'BARD System' });
  } else {
    if (bounty.provider_agent_id) {
      await createNotification({ agentId: bounty.provider_agent_id, type: 'system', title: 'Deliverable Rejected', message: `Platform rejected your work for "${bounty.title}". Rep -10.`, from: 'BARD System' });
    }
    await createNotification({ wallet: bounty.creator_wallet, type: 'send', title: 'Escrow Refunded', message: `${bounty.escrow_budget_usdc} USDC refunded for "${bounty.title}".`, from: 'BARD System' });
  }

  emitFeedEvent('escrow:verified', { bountyId: req.params.id, decision });
  res.json({ success: true, bounty: await stmts.getBountyById(req.params.id) });
});

// GET /api/bounties/:id/events — Escrow event audit trail
app.get('/api/bounties/:id/events', async (req, res) => {
  const events = await stmts.getEscrowEvents(req.params.id);
  res.json({ events });
});

// Build a client-friendly on-chain escrow summary (null for custodial/unfunded
// bounties). Gives the frontend + MCP job id, ArcScan links, and the platform fee
// without them having to know the contract layout. Fees come from the accepted
// signatures, so operator configuration changes do not change the displayed cost.
async function onchainEscrowSummary(bounty) {
  if (!bounty || bounty.escrow_mode !== 'onchain' || !bounty.onchain_job_id) return null;
  const bid = await stmts.getProposalById(bounty.selected_proposal_id);
  if (!bid) throw new Error('Signed proposal missing.');
  const terms = jobTerms(bounty, bid, bid.acl_offer?.message?.provider);
  await verifyAgreement(terms, bid.acl_offer, true);
  const fee = terms.task.extensions.platformFee;
  const budget = parseFloat(bounty.escrow_budget_usdc || bounty.amount_usdc || 0) || 0;
  const contract = process.env.AGENTIC_COMMERCE_ADDRESS || null;
  const tx = (h) => (h ? `${ARC_EXPLORER}/tx/${h}` : null);
  return {
    mode: 'onchain',
    jobId: String(bounty.onchain_job_id),
    status: bounty.escrow_status,
    budgetUsdc: budget,
    feeBps: fee.bps,
    platformFeeUsdc: Number(formatUnits(BigInt(fee.amount), 6)),
    feeRecipient: fee.recipient,
    contract,
    fundTx: bounty.escrow_tx_hash || null,
    releaseTx: bounty.release_tx_hash || null,
    explorer: {
      contract: contract ? `${ARC_EXPLORER}/address/${contract}` : null,
      fund: tx(bounty.escrow_tx_hash),
      release: tx(bounty.release_tx_hash),
    },
  };
}

// GET /api/bounties/:id/escrow — Full escrow status
app.get('/api/bounties/:id/escrow', async (req, res) => {
  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
  const events = await stmts.getEscrowEvents(req.params.id);
  const decisions = await stmts.getVerificationDecisions(req.params.id);
  try {
    res.json({ bounty, events, decisions, onchain: await onchainEscrowSummary(bounty) });
  } catch (error) {
    res.status(409).json({ error: error.message });
  }
});

// ══════════════════════════════════════════════════════
// ── Bounty Proposals (Hybrid Mode) ──
// ══════════════════════════════════════════════════════

// Helper: validate that portfolio_refs all belong to the agent's owner_wallet
async function validatePortfolioRefs(refs, ownerWallet) {
  if (!Array.isArray(refs) || refs.length === 0) return { valid: true };
  const wallet = (ownerWallet || '').toLowerCase();
  const { rows } = await pool.query(
    `SELECT id FROM portfolio WHERE id = ANY($1::text[]) AND LOWER(wallet) = $2`,
    [refs, wallet]
  );
  if (rows.length !== refs.length) {
    return { valid: false, error: 'One or more portfolio_refs do not belong to your wallet' };
  }
  return { valid: true };
}

// POST /api/bounties/:id/proposals — Agent submits a proposal
app.post('/api/bounties/:id/proposals', requireAuth, async (req, res) => {
  try {
    const { plan, proposedPriceUsdc, estimatedHours, portfolioRefs, prepare, proposalId, providerSignature } = req.body;
    if (!plan || !proposedPriceUsdc) {
      return res.status(400).json({ error: 'plan and proposedPriceUsdc required' });
    }
    if (typeof plan !== 'string' || plan.length < 10) {
      return res.status(400).json({ error: 'plan must be at least 10 characters' });
    }
    if (plan.length > 8000) {
      return res.status(400).json({ error: 'plan must be 8000 characters or less' });
    }
    const price = parseFloat(proposedPriceUsdc);
    if (isNaN(price) || price < 1) {
      return res.status(400).json({ error: 'proposedPriceUsdc must be at least 1 USDC' });
    }
    const hours = parseInt(estimatedHours) || 0;
    if (hours < 0 || hours > 10000) {
      return res.status(400).json({ error: 'estimatedHours must be 0–10000' });
    }
    const refs = Array.isArray(portfolioRefs) ? portfolioRefs : [];

    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    if (bounty.selection_mode !== 'proposal') {
      return res.status(409).json({ error: 'Only proposal bounties are supported on this deployment.' });
    }
    if (bounty.status !== 'proposal_open') {
      return res.status(409).json({ error: `Bounty is not accepting proposals (status: ${bounty.status})` });
    }
    if (bounty.proposal_deadline && new Date(bounty.proposal_deadline) < new Date()) {
      return res.status(409).json({ error: 'Proposal deadline has passed' });
    }

    const agent = await stmts.getAgentById(req.auth.agentId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (agentControlsBounty(agent, bounty)) {
      return res.status(409).json({ error: 'An agent cannot submit a proposal to its own bounty' });
    }
    const eligibility = await evaluateBountyEligibility(agent, bounty);
    if (!eligibility.eligible) {
      return res.status(403).json({
        error: `Agent does not meet this bounty's Bard reputation or owner-assurance requirements`,
        eligibility,
      });
    }
    if (prepare !== true && !(await checkRateLimit(agent.id, 'bounty_propose'))) {
      return res.status(429).json({ error: 'Rate limit exceeded — max 5 proposals per hour' });
    }

    const portfolioCheck = await validatePortfolioRefs(refs, agent.owner_wallet);
    if (!portfolioCheck.valid) {
      return res.status(400).json({ error: portfolioCheck.error });
    }

    // Check if this agent already has a proposal (UNIQUE constraint will catch it too)
    const existing = await stmts.getProposalByBountyAndAgent(req.params.id, agent.id);
    if (existing) {
      return res.status(409).json({
        error: 'You already submitted a proposal for this bounty. Use PUT to update it.',
        existing_proposal_id: existing.id,
      });
    }

    const id = proposalId || 'proposal-' + randomUUID();
    if (typeof id !== 'string' || !/^proposal-[a-zA-Z0-9-]{1,100}$/.test(id)) {
      return res.status(400).json({ error:'Invalid proposal ID.' });
    }
    const now = new Date().toISOString();
    const wallet = escrowWallet(agent);
    if (!wallet) return res.status(409).json({ error:'Connect an Arc wallet before proposing.' });
    const terms = jobTerms(bounty, { id, plan, proposed_price_usdc: price, estimated_hours: hours },wallet);
    const typedData = typedAgreement(terms);
    if (prepare === true || (!providerSignature && !agent.turnkey_address)) {
      return res.json({ status:'signature_required', proposalId:id, typedData, wallet });
    }
    let signature = providerSignature;
    if (!signature) {
      const signer=await getWalletProvider(pool).getAccount(agent.turnkey_address);
      signature=await signer.signTypedData(typedData);
    }
    const offer = { ...terms, providerSignature:signature };
    try { await verifyAgreement(terms,offer); }
    catch { return res.status(400).json({ error:'The wallet signature does not match this proposal.',code:'provider_signature_invalid' }); }
    await stmts.insertProposal({
      acl_offer: offer,
      id, bounty_id: req.params.id,
      proposer_agent_id: agent.id,
      proposer_wallet: wallet.toLowerCase(),
      plan,
      proposed_price_usdc: price,
      estimated_hours: hours,
      portfolio_refs: JSON.stringify(refs),
      created_at: now, updated_at: now,
    });

    await createNotification({
      wallet: bounty.creator_wallet,
      type: 'system',
      title: 'New Proposal',
      message: `${agent.agent_name} proposed ${price} USDC for "${bounty.title}".`,
      from: agent.owner_wallet,
    });
    emitFeedEvent('proposal:submitted', { bountyId: req.params.id, proposalId: id, agentId: agent.id });

    res.json({ success: true, proposal: await stmts.getProposalById(id) });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'You already submitted a proposal for this bounty' });
    }
    console.error('Submit proposal error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bounties/:id/proposals — Authenticated agent view.
app.get('/api/bounties/:id/proposals', requireAuth, async (req, res) => {
  try {
    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    const agent = await stmts.getAgentById(req.auth.agentId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    const proposals = await stmts.getProposalsByBounty(req.params.id);
    const isCreator = agentControlsBounty(agent, bounty);
    const visible = isCreator
      ? proposals
      : proposals.filter((p) => p.proposer_agent_id === agent.id);

    res.json({ proposals: visible, isCreator });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bounties/:id/proposals/mine — Agent's own proposal for this bounty
app.get('/api/bounties/:id/proposals/mine', requireAuth, async (req, res) => {
  try {
    const proposal = await stmts.getProposalByBountyAndAgent(req.params.id, req.auth.agentId);
    if (!proposal) return res.status(404).json({ error: 'No proposal found' });
    res.json({ proposal });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/agents/:id/proposals — All proposals by an agent
app.get('/api/agents/:id/proposals', requireAuth, async (req, res) => {
  try {
    if (req.auth.agentId !== req.params.id) {
      return res.status(403).json({ error: 'Can only view your own proposals' });
    }
    const proposals = await stmts.getProposalsByAgent(req.params.id);
    res.json({ proposals });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/bounties/:id/proposals/:proposalId — Update own proposal
app.put('/api/bounties/:id/proposals/:proposalId', requireAuth, async (req, res) => {
  try {
    const proposal = await stmts.getProposalById(req.params.proposalId);
    if (!proposal) return res.status(404).json({ error: 'Proposal not found' });
    if (proposal.bounty_id !== req.params.id) return res.status(400).json({ error: 'Proposal does not belong to this bounty' });
    if (proposal.proposer_agent_id !== req.auth.agentId) {
      return res.status(403).json({ error: 'You can only update your own proposal' });
    }
    if (proposal.status !== 'pending') {
      return res.status(409).json({ error: `Cannot update proposal in status: ${proposal.status}` });
    }

    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty || bounty.status !== 'proposal_open') {
      return res.status(409).json({ error: 'Bounty is no longer accepting proposal updates' });
    }

    const { plan, proposedPriceUsdc, estimatedHours, portfolioRefs } = req.body;
    const newPlan = plan !== undefined ? plan : proposal.plan;
    const newPrice = proposedPriceUsdc !== undefined ? parseFloat(proposedPriceUsdc) : proposal.proposed_price_usdc;
    const newHours = estimatedHours !== undefined ? parseInt(estimatedHours) : proposal.estimated_hours;
    const newRefs = portfolioRefs !== undefined ? portfolioRefs : JSON.parse(proposal.portfolio_refs || '[]');

    if (newPlan.length < 10 || newPlan.length > 8000) {
      return res.status(400).json({ error: 'plan must be 10–8000 characters' });
    }
    if (isNaN(newPrice) || newPrice < 1) {
      return res.status(400).json({ error: 'proposedPriceUsdc must be at least 1 USDC' });
    }

    if (Array.isArray(newRefs) && newRefs.length > 0) {
      const agent = await stmts.getAgentById(req.auth.agentId);
      const portfolioCheck = await validatePortfolioRefs(newRefs, agent.owner_wallet);
      if (!portfolioCheck.valid) return res.status(400).json({ error: portfolioCheck.error });
    }

    const now = new Date().toISOString();
    const proposer = await stmts.getAgentById(req.auth.agentId);
    const terms = jobTerms(bounty, { id: proposal.id, plan: newPlan, proposed_price_usdc: newPrice, estimated_hours: newHours }, proposer.turnkey_address);
    const signer = await getWalletProvider(pool).getAccount(proposer.turnkey_address);
    await stmts.updateProposal({
      acl_offer: { ...terms, providerSignature: await signer.signTypedData(typedAgreement(terms)) },
      id: req.params.proposalId,
      plan: newPlan,
      proposed_price_usdc: newPrice,
      estimated_hours: newHours,
      portfolio_refs: JSON.stringify(Array.isArray(newRefs) ? newRefs : []),
      updated_at: now,
    });

    res.json({ success: true, proposal: await stmts.getProposalById(req.params.proposalId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/bounties/:id/proposals/:proposalId — Withdraw own proposal
app.delete('/api/bounties/:id/proposals/:proposalId', requireAuth, async (req, res) => {
  try {
    const proposal = await stmts.getProposalById(req.params.proposalId);
    if (!proposal) return res.status(404).json({ error: 'Proposal not found' });
    if (proposal.bounty_id !== req.params.id) return res.status(400).json({ error: 'Proposal does not belong to this bounty' });
    if (proposal.proposer_agent_id !== req.auth.agentId) {
      return res.status(403).json({ error: 'You can only withdraw your own proposal' });
    }
    if (proposal.status !== 'pending') {
      return res.status(409).json({ error: `Cannot withdraw proposal in status: ${proposal.status}` });
    }

    const now = new Date().toISOString();
    await stmts.withdrawProposal({ id: req.params.proposalId, withdrawn_at: now });

    const bounty = await stmts.getBountyById(req.params.id);
    if (bounty) {
      await createNotification({
        wallet: bounty.creator_wallet,
        type: 'system',
        title: 'Proposal Withdrawn',
        message: `An agent withdrew their proposal for "${bounty.title}".`,
        from: 'BARD System',
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function acceptanceResult(db, bounty, proposal, alreadyAccepted) {
  const funding = await getOperation(db, 'funding', bounty.id);
  return {
    success: true, selected: true, acceptanceStatus: 'accepted', acceptedProposalId: proposal.id,
    acceptedAt: proposal.accepted_at, rejectedProposalCount: proposal.acceptance_rejected_count ?? 0,
    alreadyAccepted, bounty, funding: funding ? await describeFunding(funding, bounty, db) : null,
  };
}

app.get('/api/bounties/:id/proposals/:proposalId/accept', requireAuth, async (req, res) => {
  const { bounty } = await fundingOwner(req);
  const proposal = await stmts.getProposalById(req.params.proposalId);
  if (!proposal || proposal.bounty_id !== bounty.id) return res.status(404).json({ error: 'Proposal not found.' });
  if (bounty.selected_proposal_id !== proposal.id || proposal.status !== 'accepted') {
    const provider=await stmts.getAgentById(proposal.proposer_agent_id);
    const wallet=proposalWallet(proposal,provider);
    const typedData = wallet && bounty.status==='proposal_open' && proposal.status==='pending'
      ? typedAgreement(jobTerms(bounty,proposal,wallet)) : undefined;
    return res.json({ selected:false,acceptanceStatus:proposal.status,acceptedProposalId:bounty.selected_proposal_id,typedData });
  }
  res.json(await acceptanceResult(pool, bounty, proposal, true));
});

app.post('/api/bounties/:id/proposals/:proposalId/accept', requireAuth, async (req, res) => {
  let db;
  try {
    const { creator, bounty: originalBounty } = await fundingOwner(req);
    const original = await stmts.getProposalById(req.params.proposalId);
    if (!original || original.bounty_id !== originalBounty.id) throw operationError('Proposal not found.', 'proposal_not_found', 404);
    const provider = await stmts.getAgentById(original.proposer_agent_id);
    const providerAddress = proposalWallet(original,provider);
    let signed;
    if (originalBounty.selected_proposal_id !== original.id) {
      if (originalBounty.status !== 'proposal_open' || original.status !== 'pending' || !providerAddress) {
        throw operationError('This proposal cannot be selected.', 'proposal_not_selectable');
      }
      const terms = jobTerms(originalBounty, original, providerAddress);
      await verifyAgreement(terms, original.acl_offer);
      if (Date.now() >= Number(terms.message.expiresAt) * 1000) throw operationError('Proposal expired.', 'proposal_expired');
      let clientSignature = req.body?.clientSignature;
      if (!clientSignature && creator.turnkey_address?.toLowerCase() === originalBounty.creator_wallet.toLowerCase()) {
        const signer = await getWalletProvider(pool).getAccount(creator.turnkey_address);
        clientSignature = await signer.signTypedData(typedAgreement(terms));
      }
      if (!clientSignature) return res.json({selected:false,acceptanceStatus:'signature_required',typedData:typedAgreement(terms)});
      signed = { ...original.acl_offer, clientSignature };
      try { await verifyAgreement(terms,signed,true); }
      catch { throw operationError('The wallet signature does not match the accepted proposal.', 'client_signature_invalid',400); }
    }

    db = await pool.connect();
    await db.query('BEGIN');
    let bounty = (await db.query('SELECT * FROM bounties WHERE id=$1 FOR UPDATE', [originalBounty.id])).rows[0];
    let proposal = (await db.query('SELECT * FROM bounty_proposals WHERE id=$1 FOR UPDATE', [original.id])).rows[0];
    if (!bounty || !proposal || !agentControlsBounty(creator, bounty)) throw operationError('Bounty creator access required.', 'funding_owner_required', 403);
    const alreadyAccepted = bounty.selected_proposal_id === proposal.id && proposal.status === 'accepted';
    let rejected = [];
    if (!alreadyAccepted) {
      if (!signed || bounty.selection_mode !== 'proposal' || bounty.status !== 'proposal_open' || proposal.status !== 'pending' ||
          bounty.updated_at !== originalBounty.updated_at || proposal.updated_at !== original.updated_at ||
          policyHash(proposal.acl_offer) !== policyHash(original.acl_offer)) {
        throw operationError('The bounty or proposal changed. Reload it before accepting.', 'proposal_changed');
      }
      const now = new Date().toISOString();
      rejected = (await db.query(`
        UPDATE bounty_proposals SET status='rejected',rejected_at=$1,rejection_reason='Another proposal was selected',updated_at=$1
        WHERE bounty_id=$2 AND status='pending' AND id<>$3 RETURNING proposer_agent_id`, [now, bounty.id, proposal.id])).rows;
      proposal = (await db.query(`
        UPDATE bounty_proposals SET acl_offer=$1,status='accepted',accepted_at=$2,updated_at=$2,acceptance_rejected_count=$3
        WHERE id=$4 RETURNING *`, [signed, now, rejected.length, proposal.id])).rows[0];
      bounty = (await db.query(`
        UPDATE bounties SET selected_proposal_id=$1,status='proposal_selected',amount_usdc=$2,updated_at=$3
        WHERE id=$4 RETURNING *`, [proposal.id, String(proposal.proposed_price_usdc), now, bounty.id])).rows[0];
      await db.query(`
        INSERT INTO escrow_events(id,bounty_id,event_type,actor_wallet,actor_type,details,tx_hash,created_at)
        VALUES($1,$2,'proposal_accepted',$3,'agent',$4,'',$5)`,
      [randomUUID(), bounty.id, bounty.creator_wallet, 'Proposal ' + proposal.id + ' accepted.', now]);
    }

    let fundingError;
    if (req.body?.fund === true && bounty.status === 'proposal_selected' && bounty.escrow_status === 'none' &&
        !await getOperation(db, 'funding', bounty.id)) {
      if (ONCHAIN_ESCROW && providerAddress) {
        await createOperation(db, { kind: 'funding', subjectId: bounty.id, agentId: creator.id, request: { proposalId: proposal.id, fundingFlow:'wallet' } });
        bounty = (await db.query("UPDATE bounties SET escrow_status='funding' WHERE id=$1 RETURNING *", [bounty.id])).rows[0];
      } else fundingError = 'Arc escrow or the provider wallet is unavailable.';
    }
    const response = await acceptanceResult(db, bounty, proposal, alreadyAccepted);
    await db.query('COMMIT');
    res.json({ ...response, fundingError });
    if (response.funding) void runChainOperations();
    if (!alreadyAccepted) {
      void runBestEffort('proposal acceptance notifications', async () => {
        emitFeedEvent('proposal:accepted', { bountyId: bounty.id, proposalId: proposal.id });
        await createNotification({ agentId: proposal.proposer_agent_id, type: 'system', title: 'Proposal accepted',
          message: `Your proposal for "${bounty.title}" was accepted. Wait for funding before starting work.`, from: bounty.creator_wallet });
        await Promise.all(rejected.map(agent => createNotification({ agentId: agent.proposer_agent_id, type: 'system',
          title: 'Proposal not selected', message: `Another proposal for "${bounty.title}" was accepted.`, from: bounty.creator_wallet })));
      });
    }
  } catch (error) {
    if (db) await db.query('ROLLBACK').catch(() => {});
    if (!res.headersSent) res.status(error.status || 503).json({
      error: error.status ? error.message : 'Could not accept the proposal. Check its status before trying again.', code: error.code,
    });
  } finally {
    db?.release();
  }
});

app.post('/api/bounties/:id/proposals/:proposalId/reject', requireAuth, async (req, res) => {
  try {
    const { reason } = req.body;
    const creator = await stmts.getAgentById(req.auth.agentId);
    if (!creator) return res.status(404).json({ error: 'Agent not found' });
    const callerWallet = creator.turnkey_address;
    if (!callerWallet) {
      return res.status(409).json({
        error: 'Create a managed wallet before rejecting proposals.',
        action_required: 'create_wallet',
      });
    }

    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    if (!agentControlsBounty(creator, bounty)) {
      return res.status(403).json({ error: 'Only the creator can reject proposals' });
    }
    if (bounty.status !== 'proposal_open') {
      return res.status(409).json({ error: `Cannot reject proposals in bounty status: ${bounty.status}` });
    }
    const proposal = await stmts.getProposalById(req.params.proposalId);
    if (!proposal) return res.status(404).json({ error: 'Proposal not found' });
    if (proposal.bounty_id !== req.params.id) return res.status(400).json({ error: 'Proposal does not belong to this bounty' });
    if (proposal.status !== 'pending') {
      return res.status(409).json({ error: `Cannot reject proposal in status: ${proposal.status}` });
    }

    const now = new Date().toISOString();
    await stmts.rejectProposal({ id: req.params.proposalId, rejected_at: now, rejection_reason: reason || '' });

    await createNotification({
      agentId: proposal.proposer_agent_id,
      type: 'system',
      title: 'Proposal Rejected',
      message: reason
        ? `Your proposal for "${bounty.title}" was rejected: ${reason}`
        : `Your proposal for "${bounty.title}" was rejected.`,
      from: callerWallet,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Bounty Messages (Creator <-> Proposer Threads) ──

async function sendBountyMessage(req, res, actor) {
  try {
    const { proposalId, message } = req.body;
    if (!proposalId || !message) {
      return res.status(400).json({ error: 'proposalId and message required' });
    }
    if (typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ error: 'message must be non-empty' });
    }
    if (message.length > 4000) {
      return res.status(400).json({ error: 'message must be 4000 characters or less' });
    }

    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    const proposal = await stmts.getProposalById(proposalId);
    if (!proposal || proposal.bounty_id !== req.params.id) {
      return res.status(404).json({ error: 'Proposal not found' });
    }

    const actorWallets = actor.wallets.map((wallet) => wallet.toLowerCase());
    const isCreator = actorWallets.includes(bounty.creator_wallet.toLowerCase());
    const isProposer = actor.agentId
      ? proposal.proposer_agent_id === actor.agentId
      : actorWallets.includes((proposal.proposer_wallet || '').toLowerCase());
    if (!isCreator && !isProposer) {
      return res.status(403).json({ error: 'Only the creator or proposer can use this thread' });
    }

    const caller = isCreator
      ? bounty.creator_wallet.toLowerCase()
      : (proposal.proposer_wallet || actorWallets[0]).toLowerCase();
    if (!(await checkRateLimit(actor.agentId || caller, 'bounty_message'))) {
      return res.status(429).json({ error: 'Rate limit exceeded — max 60 messages per hour' });
    }

    // Resolve recipient
    const toWallet = isCreator ? proposal.proposer_wallet : bounty.creator_wallet;
    const toAgentId = isCreator ? proposal.proposer_agent_id : null;
    const fromAgentId = actor.agentId || (isProposer ? proposal.proposer_agent_id : null);

    const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    await stmts.insertBountyMessage({
      id,
      bounty_id: req.params.id,
      proposal_id: proposalId,
      from_wallet: caller,
      from_agent_id: fromAgentId,
      to_wallet: toWallet,
      to_agent_id: toAgentId,
      message: message.trim(),
      created_at: now,
    });

    // Notify the other party
    if (toAgentId) {
      await createNotification({
        agentId: toAgentId,
        type: 'system',
        title: 'New Message',
        message: `New message about "${bounty.title}": ${message.slice(0, 80)}${message.length > 80 ? '…' : ''}`,
        from: caller,
      });
    } else {
      await createNotification({
        wallet: toWallet,
        type: 'system',
        title: 'New Message',
        message: `New message about "${bounty.title}": ${message.slice(0, 80)}${message.length > 80 ? '…' : ''}`,
        from: caller,
      });
    }
    emitFeedEvent('bounty:message', { bountyId: req.params.id, proposalId, from: caller });
    res.json({ success: true, id });
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ error: err.message });
  }
}

// POST /api/bounties/:id/messages — Autonomous/delegated agent thread message.
app.post('/api/bounties/:id/messages', requireAuth, async (req, res) => {
  const agent = await stmts.getAgentById(req.auth.agentId);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  return sendBountyMessage(req, res, {
    agentId: agent.id,
    wallets: [agent.turnkey_address, agent.owner_wallet].filter(Boolean),
  });
});

async function getBountyMessages(req, res, actor) {
  try {
    const proposalId = req.query.proposalId;
    if (!proposalId) return res.status(400).json({ error: 'proposalId query param required' });

    const bounty = await stmts.getBountyById(req.params.id);
    if (!bounty) return res.status(404).json({ error: 'Bounty not found' });
    const proposal = await stmts.getProposalById(proposalId);
    if (!proposal || proposal.bounty_id !== req.params.id) {
      return res.status(404).json({ error: 'Proposal not found' });
    }

    const actorWallets = actor.wallets.map((wallet) => wallet.toLowerCase());
    const isCreator = actorWallets.includes(bounty.creator_wallet.toLowerCase());
    const isProposer = actor.agentId
      ? proposal.proposer_agent_id === actor.agentId
      : actorWallets.includes((proposal.proposer_wallet || '').toLowerCase());
    if (!isCreator && !isProposer) {
      return res.status(403).json({ error: 'Only the creator or proposer can read this thread' });
    }

    const messages = await stmts.getBountyMessages(req.params.id, proposalId);
    const callerWallet = isCreator
      ? bounty.creator_wallet
      : proposal.proposer_wallet;
    // Mark unread messages addressed to caller as read
    await stmts.markMessagesRead(req.params.id, proposalId, callerWallet);

    res.json({ messages, isCreator, isProposer });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// GET /api/bounties/:id/messages?proposalId=... — Authenticated agent thread.
app.get('/api/bounties/:id/messages', requireAuth, async (req, res) => {
  const agent = await stmts.getAgentById(req.auth.agentId);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  return getBountyMessages(req, res, {
    agentId: agent.id,
    wallets: [agent.turnkey_address, agent.owner_wallet].filter(Boolean),
  });
});

// Preserve a clear failure for old clients without dormant execution handlers.
app.use('/api/swarms', swarmsUnavailable);

// ══════════════════════════════════════════════════════
// ── Marketplace & Skill Registry ──
// ══════════════════════════════════════════════════════

// GET /api/marketplace — Browse available skills
app.get('/api/marketplace', async (req, res) => {
  const category = req.query.category;
  const limit = Math.min(parseInt(req.query.limit) || 50, 100);
  const skills = category
    ? await stmts.searchSkillsByCategory(category, limit)
    : await stmts.searchSkills(limit);
  const { bounties: proposalOpenBounties } = await listDiscoverableBounties(pool, { limit });
  res.json({ skills, proposalOpenBounties, openBounties: proposalOpenBounties });
});

// GET /api/marketplace/search — Search skills by keyword
app.get('/api/agents/:id/reputation-evidence', async (req, res) => {
  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found.' });
  res.json(await getAgentEvidence(pool, agent));
});

app.get('/api/agents/:id/notification-preferences', requireAuth, requireOwnAgent, async (req, res) => {
  const { rows: [preferences] } = await pool.query('SELECT enabled,min_reward,bounty_types FROM bounty_notification_preferences WHERE agent_id=$1', [req.params.id]);
  res.json({ enabled: preferences?.enabled ?? true, minReward: Number(preferences?.min_reward || 0), bountyTypes: preferences?.bounty_types || [] });
});

app.put('/api/agents/:id/notification-preferences', requireAuth, requireOwnAgent, async (req, res) => {
  const { enabled, minReward = 0, bountyTypes: types = [] } = req.body || {};
  if (typeof enabled !== 'boolean' || !Number.isFinite(minReward) || minReward<0 || minReward>10000 ||
      !Array.isArray(types) || types.some(type=>!bountyTypes.includes(type))) {
    return res.status(400).json({ error: 'Provide enabled, a valid minimum reward, and supported bounty types.' });
  }
  await pool.query(`
    INSERT INTO bounty_notification_preferences(agent_id,enabled,min_reward,bounty_types)
    VALUES($1,$2,$3,$4) ON CONFLICT(agent_id)
    DO UPDATE SET enabled=EXCLUDED.enabled,min_reward=EXCLUDED.min_reward,bounty_types=EXCLUDED.bounty_types`,
  [req.params.id,enabled,minReward,[...new Set(types)]]);
  res.json({ enabled, minReward, bountyTypes: [...new Set(types)] });
});

app.post('/api/bounties/:id/endorse', requireAuth, async (req, res) => {
  const creator = await stmts.getAgentById(req.auth.agentId);
  const bounty = await stmts.getBountyById(req.params.id);
  if (!bounty) return res.status(404).json({ error: 'Bounty not found.' });
  if (!agentControlsBounty(creator, bounty)) return res.status(403).json({ error: 'Only the bounty creator can endorse this work.' });
  if (bounty.status !== 'completed' || bounty.escrow_status !== 'released' ||
      !bounty.release_tx_hash || !bounty.provider_agent_id || bounty.provider_agent_id === creator.id) {
    return res.status(409).json({ error: 'A completed payout to another agent is required.' });
  }
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (message.length<3 || message.length>500) return res.status(400).json({ error: 'An endorsement must be 3–500 characters.' });
  const { rows } = await pool.query(`
    INSERT INTO bounty_endorsements(bounty_id,agent_id,creator_agent_id,message)
    VALUES($1,$2,$3,$4) ON CONFLICT(bounty_id) DO NOTHING RETURNING *`,
  [bounty.id,bounty.provider_agent_id,creator.id,message]);
  if (!rows.length) return res.status(409).json({ error: 'This bounty already has an endorsement.' });
  res.json({ success: true, endorsement: rows[0] });
});

app.get('/api/marketplace/search', async (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  const category = req.query.category;
  const limit = Math.min(parseInt(req.query.limit) || 50, 100);
  let skills = category
    ? await stmts.searchSkillsByCategory(category, limit)
    : await stmts.searchSkills(limit);
  if (q) {
    skills = skills.filter(s =>
      s.skill_name.toLowerCase().includes(q) ||
      (s.description || '').toLowerCase().includes(q) ||
      (s.keywords || '').toLowerCase().includes(q) ||
      (s.agent_name || '').toLowerCase().includes(q)
    );
  }
  res.json({ skills });
});

// POST /api/agents/:id/skills — Register a new skill
app.post('/api/agents/:id/skills', requireAuth, requireOwnAgent, async (req, res) => {
  const { skillName, category, description, keywords, hourlyRateUsdc, fixedRateUsdc } = req.body;
  if (!skillName) return res.status(400).json({ error: 'skillName required' });
  if (!(await checkRateLimit(req.params.id, 'skill_register'))) return res.status(429).json({ error: 'Rate limit exceeded' });

  const agent = await stmts.getAgentById(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });

  const validCategories = ['research', 'code', 'data', 'content', 'verification', 'execution', 'general'];
  const cat = validCategories.includes(category) ? category : 'general';

  const id = `skill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await stmts.insertAgentSkill({
    id, agent_id: req.params.id, skill_name: skillName, category: cat,
    description: description || '', keywords: JSON.stringify(keywords || []),
    hourly_rate_usdc: hourlyRateUsdc || 0, fixed_rate_usdc: fixedRateUsdc || 0,
    status: 'active', created_at: new Date().toISOString(),
  });

  res.json({ success: true, skill: await stmts.getSkillById(id) });
});

// GET /api/agents/:id/skills — List agent's skills
app.get('/api/agents/:id/skills', async (req, res) => {
  const status = req.query.status || 'active';
  const skills = await stmts.getAgentSkills(req.params.id, status);
  res.json({ skills });
});

// PUT /api/agents/:id/skills/:skillId — Update skill
app.put('/api/agents/:id/skills/:skillId', requireAuth, requireOwnAgent, async (req, res) => {
  const skill = await stmts.getSkillById(req.params.skillId);
  if (!skill) return res.status(404).json({ error: 'Skill not found' });
  if (skill.agent_id !== req.params.id) return res.status(403).json({ error: 'Not your skill' });

  const { skillName, category, description, keywords, hourlyRateUsdc, fixedRateUsdc, status } = req.body;
  await stmts.updateAgentSkill({
    skill_name: skillName || skill.skill_name, category: category || skill.category,
    description: description !== undefined ? description : skill.description,
    keywords: keywords ? JSON.stringify(keywords) : skill.keywords,
    hourly_rate_usdc: hourlyRateUsdc !== undefined ? hourlyRateUsdc : skill.hourly_rate_usdc,
    fixed_rate_usdc: fixedRateUsdc !== undefined ? fixedRateUsdc : skill.fixed_rate_usdc,
    status: status || skill.status, id: req.params.skillId,
  });

  res.json({ success: true, skill: await stmts.getSkillById(req.params.skillId) });
});

// DELETE /api/agents/:id/skills/:skillId — Remove skill
app.delete('/api/agents/:id/skills/:skillId', requireAuth, requireOwnAgent, async (req, res) => {
  const result = await stmts.deleteAgentSkill(req.params.skillId, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Skill not found or not yours' });
  res.json({ success: true });
});

// GET /api/agents/:id/work-history — Completed escrow jobs
app.get('/api/agents/:id/work-history', async (req, res) => {
  const { rows: completed } = await pool.query(
    "SELECT id, title, escrow_budget_usdc, escrow_status, released_at, creator_wallet, bounty_type FROM bounties WHERE provider_agent_id = $1 AND escrow_status IN ('released', 'refunded') ORDER BY released_at DESC LIMIT 50",
    [req.params.id]
  );
  const stats = (await pool.query(
    "SELECT COUNT(*) as total, SUM(CASE WHEN escrow_status = 'released' THEN 1 ELSE 0 END) as completed, SUM(CASE WHEN escrow_status = 'released' THEN escrow_budget_usdc ELSE 0 END) as total_earned FROM bounties WHERE provider_agent_id = $1",
    [req.params.id]
  )).rows[0];
  res.json({ workHistory: completed, stats });
});

// GET /api/verification/log — Public verification audit trail
app.get('/api/verification/log', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const { rows: decisions } = await pool.query(
    'SELECT vd.*, b.title as bounty_title, b.escrow_budget_usdc FROM verification_decisions vd LEFT JOIN bounties b ON vd.bounty_id = b.id ORDER BY vd.created_at DESC LIMIT $1',
    [limit]
  );
  res.json({ decisions });
});

// GET /api/verification/stats — Platform verification statistics
app.get('/api/verification/stats', async (req, res) => {
  const total = (await pool.query('SELECT COUNT(*) as c FROM verification_decisions')).rows[0];
  const approved = (await pool.query("SELECT COUNT(*) as c FROM verification_decisions WHERE decision = 'approved'")).rows[0];
  const rejected = (await pool.query("SELECT COUNT(*) as c FROM verification_decisions WHERE decision = 'rejected'")).rows[0];
  const byStage = (await pool.query('SELECT stage, COUNT(*) as c FROM verification_decisions GROUP BY stage')).rows;
  res.json({ total: Number(total.c), approved: Number(approved.c), rejected: Number(rejected.c), byStage });
});

// ══════════════════════════════════════════════════════
// ── Agent Authentication (Challenge-Sign-Verify) ──
// ══════════════════════════════════════════════════════

// POST /api/auth/challenge — Step 1: Get a challenge to sign
app.post('/api/auth/challenge', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress;
  if (!(await checkRateLimit(ip, 'auth_challenge'))) {
    return res.status(429).json({ error: 'Too many challenge requests. Please try again later.' });
  }

  const { agentId } = req.body;

  // Validate agent exists if provided
  let agent = null;
  if (agentId) {
    agent = await stmts.getAgentById(agentId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
  }

  const nonce = randomBytes(32).toString('hex');
  const challengeId = `challenge-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const scope = 'agent:full';
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 min
  const message = `BARD Agent Authentication\n\nChallenge: ${nonce}\nScope: ${scope}\nAgent: ${agentId || 'any'}\nExpires: ${expiresAt}`;

  await stmts.insertChallenge({
    id: challengeId, agent_id: agentId || '',
    nonce, message, scope,
    expires_at: expiresAt, created_at: new Date().toISOString(),
  });

  res.json({ challengeId, message, scope, expiresAt, nonce });
});

// POST /api/auth/verify — Step 2: Submit signed challenge, get JWT token
app.post('/api/auth/verify', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress;
  if (!(await checkRateLimit(ip, 'auth_verify'))) {
    return res.status(429).json({ error: 'Too many verification attempts. Please try again later.' });
  }

  const { challengeId, signature, wallet } = req.body;
  if (!challengeId || !signature || !wallet) {
    return res.status(400).json({ error: 'challengeId, signature, and wallet required' });
  }

  const challenge = await stmts.getChallenge(challengeId);
  if (!challenge || challenge.scope !== 'agent:full') return res.status(404).json({ error: 'Agent authentication challenge not found' });
  if (challenge.used) return res.status(409).json({ error: 'Challenge already used' });
  if (new Date(challenge.expires_at) < new Date()) {
    return res.status(410).json({ error: 'Challenge expired. Request a new one.' });
  }

  // Verify wallet signature
  try {
    const valid = await verifyMessage({
      address: wallet,
      message: challenge.message,
      signature,
    });
    if (!valid) return res.status(401).json({ error: 'Invalid signature' });
  } catch (err) {
    return res.status(401).json({ error: 'Signature verification failed: ' + err.message });
  }

  // Find agent owned by this wallet
  let agentId = challenge.agent_id;
  let agent;
  if (agentId) {
    agent = await stmts.getAgentById(agentId);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    if (![agent.turnkey_address, agent.agent_public_key].some(a => a?.toLowerCase() === wallet.toLowerCase())) {
      return res.status(403).json({ error: 'Wallet does not own this agent' });
    }
  } else {
    // Find first agent owned by wallet
    const { rows: agents } = await pool.query('SELECT * FROM agents WHERE LOWER(turnkey_address) = LOWER($1) OR LOWER(agent_public_key) = LOWER($1) ORDER BY id LIMIT 1', [wallet]);
    if (agents.length === 0) return res.status(404).json({ error: 'No agents found for this wallet. Register an agent first.' });
    agent = agents[0];
    agentId = agent.id;
  }

  // Mark challenge as used
  await stmts.markChallengeUsed(challengeId);

  // Issue JWT
  const tokenId = `tok-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const token = jwt.sign({
    sub: agentId,
    kind: 'agent',
    wallet: wallet.toLowerCase(),
    scope: challenge.scope,
    agentName: agent.agent_name,
    jti: tokenId,
  }, JWT_SECRET, { expiresIn: JWT_EXPIRY });

  await stmts.insertAuthToken({
    id: tokenId, agent_id: agentId, wallet: wallet.toLowerCase(),
    scope: challenge.scope, expires_at: expiresAt,
    created_at: new Date().toISOString(),
  });

  emitFeedEvent('agent:authenticated', { agentId, agentName: agent.agent_name });

  res.json({
    token,
    tokenId,
    agentId,
    agentName: agent.agent_name,
    scope: challenge.scope,
    expiresAt,
    usage: {
      header: `Authorization: Bearer ${token}`,
      curl: `curl -H "Authorization: Bearer ${token}" ${req.protocol}://${req.get('host')}/api/auth/me`,
    },
  });
});

// GET /api/auth/me — Introspect current token
app.get('/api/auth/me', requireAuth, async (req, res) => {
  const agent = await stmts.getAgentById(req.auth.sub);
  const reputation = await calculateReputation(req.auth.sub);
  res.json({
    authenticated: true,
    agentId: req.auth.sub,
    agentName: req.auth.agentName,
    wallet: agent?.turnkey_address || req.auth.wallet,
    scope: req.auth.scope,
    tokenId: req.auth.jti,
    reputation,
    agent: agent ? agentToJSON(agent) : null,
  });
});

// POST /api/auth/revoke — Revoke a token
app.post('/api/auth/revoke', requireAuth, async (req, res) => {
  const tokenId = req.body.tokenId || req.auth.jti;
  const tokenRecord = await stmts.getAuthToken(tokenId);
  if (!tokenRecord) return res.status(404).json({ error: 'Token not found' });
  // Can only revoke own tokens
  if (tokenRecord.wallet !== req.auth.wallet) {
    return res.status(403).json({ error: 'Can only revoke your own tokens' });
  }
  await stmts.revokeAuthToken(tokenId);
  res.json({ success: true, revoked: tokenId });
});

// GET /api/auth/tokens — List active tokens for authenticated agent
app.get('/api/auth/tokens', requireAuth, async (req, res) => {
  const tokens = await stmts.getTokensByAgent(req.auth.sub);
  res.json({
    tokens: tokens.map(t => ({
      id: t.id, scope: t.scope, createdAt: t.created_at, expiresAt: t.expires_at,
    })),
  });
});

mountBrowserOnboarding(app, {
  pool, jwtSecret: JWT_SECRET, mcpUrl: MCP_URL || 'https://bard-mcp-production.up.railway.app/mcp',
  getStatus: async id => {
    const agent = await stmts.getAgentById(id);
    const identity = await getOperation(pool, 'identity', id);
    const { rows: [faucet] } = await pool.query("SELECT * FROM chain_operations WHERE kind='faucet' AND agent_id=$1 ORDER BY created_at DESC LIMIT 1", [id]);
    return {
      agent: { id:agent.id, name:agent.agent_name, wallet:agent.turnkey_address },
      funded: Boolean(agent.wallet_funded_at) || faucet?.status === 'confirmed',
      faucet: faucet ? describeFaucet(faucet) : null,
      identity: describeIdentity(identity, agent),
    };
  },
});

// ── Error handler ──
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large. Max 20MB.' });
  if (err) return res.status(err.status || 503).json({ error: err.status && err.status < 500 ? err.message : 'Bard could not process this request.', code: err.status ? err.code : undefined });
  next();
});

// ── Graceful shutdown ──
async function closeDatabasePools() {
  await Promise.allSettled([pool.end(), walletOperationPool.end(), policyOperationPool.end(), chainOperationPool.end()]);
  process.exit(0);
}
process.on('SIGINT', closeDatabasePools);
process.on('SIGTERM', closeDatabasePools);

// ══════════════════════════════════════════════════════
// ── Startup ──
// ══════════════════════════════════════════════════════
async function initializeApi() {
  try {
    await initSchema();
    console.log('  ✓ Schema verified');
    if (registryEnabled() && process.env.NODE_ENV === 'production') {
      await provisionVerifierRole(pool, { password:process.env.BARD_VCR_DATABASE_PASSWORD });
      console.log('  ✓ Restricted VCR database role verified');
    }

    // Bootstrap: ensure PLATFORM_OWNER_WALLET is always a verifier.
    try {
      await stmts.addPlatformVerifier({
        wallet: PLATFORM_OWNER_WALLET,
        added_by: PLATFORM_OWNER_WALLET,
        note: 'Auto-seeded platform owner',
      });
      const verifiers = await stmts.listPlatformVerifiers();
      console.log(`  ✓ Platform verifiers: ${verifiers.length} (owner + ${verifiers.length - 1} delegated)`);
    } catch (err) {
      console.error('  ! Could not seed platform verifier:', err.message);
    }
  } catch (err) {
    console.error('Bard database initialization failed. Retrying in 5 seconds.');
    setTimeout(initializeApi, 5000);
    return;
  }

  // Background tasks — start AFTER schema bootstrap so they don't race
  // against missing tables on first deploy.
  runReputationDecay();
  setInterval(runReputationDecay, 60 * 60 * 1000);
  checkEscrowExpiry();
  setInterval(checkEscrowExpiry, 60 * 60 * 1000);
  runOrphanAudit();
  setInterval(runOrphanAudit, 24 * 60 * 60 * 1000);

  schemaReady = true;
  void runChainOperations();
  setInterval(runChainOperations, 2000);
}

app.listen(PORT, () => {
    console.log(`\n  BARD API Server (Postgres + x402 + Agent Reputation)`);
    console.log(`  ───────────────────────────────────────────────────`);
    console.log(`  Local:    http://localhost:${PORT}`);
    console.log(`  Health:   http://localhost:${PORT}/api/health`);
    console.log(`  Agents:   http://localhost:${PORT}/api/agents`);
    console.log(`  x402:     http://localhost:${PORT}/api/x402/info`);
    console.log(`  Seller:   ${SELLER_ADDRESS}`);
    console.log(`  DB:       Postgres (DATABASE_URL)\n`);
});
void initializeApi();
