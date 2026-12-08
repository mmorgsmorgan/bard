/**
 * BARD MCP Handler — pure functions, no I/O setup. Published as @bard/mcp-core.
 *
 * Consumed by:
 *   - mcp-server/server.js — hosted Streamable HTTP transport on Railway
 *   - mcp/server.js        — local stdio wrapper for subprocess transport
 *   - backend (optionally) — if any future feature needs in-process MCP calls
 *
 * The token is threaded through every call so multiple concurrent users can
 * share a single hosted instance.
 */

import { createHash, createHmac, randomBytes } from 'crypto';
import { readFileSync } from 'fs';

// Every transport serves the same bundled guide. Entry-point wrappers are not
// fallbacks: they would send clients back to this tool without any instructions.
const SKILL_CONTENT = readFileSync(new URL('./skill.md', import.meta.url), 'utf8');
if (!SKILL_CONTENT.trim()) throw new Error('The bundled Bard agent guide is empty.');

function apiBase() {
  const port = process.env.PORT || 4000;
  return (process.env.BARD_API || `http://localhost:${port}`).replace(/\/$/, '');
}

async function apiFetch(path, opts = {}, token = '') {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const mcpSecret = process.env.MCP_INTERNAL_SECRET;
  if (mcpSecret && token) {
    const timestamp = Date.now().toString();
    const nonce = randomBytes(16).toString('hex');
    const method = String(opts.method || 'GET').toUpperCase();
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const bodyHash = createHash('sha256').update(
      typeof opts.body === 'string' ? opts.body : ''
    ).digest('hex');
    const payload = `${timestamp}\n${nonce}\n${method}\n${path}\n${tokenHash}\n${bodyHash}`;
    headers['X-Bard-MCP-Timestamp'] = timestamp;
    headers['X-Bard-MCP-Nonce'] = nonce;
    headers['X-Bard-MCP-Body-SHA256'] = bodyHash;
    headers['X-Bard-MCP-Signature'] = createHmac('sha256', mcpSecret)
      .update(payload)
      .digest('hex');
  }
  return fetch(`${apiBase()}${path}`, { signal: AbortSignal.timeout(25_000), ...opts, headers });
}

async function requireAgentId(token) {
  if (!token) return { error: 'Not authenticated. Provide a Bearer token.' };
  const meRes = await apiFetch('/api/auth/me', {}, token);
  if (!meRes.ok) return { error: 'Not authenticated. Token is invalid or expired.' };
  const me = await meRes.json();
  if (!me?.agentId) {
    return { error: 'Token has no agentId claim — re-authenticate with `bard auth --turnkey`.' };
  }
  // Verify the agent row actually exists on THIS backend. Tokens are signed
  // with a shared JWT_SECRET and validate across all BARD deployments, but
  // each deployment has its own Postgres — so a token can pass /auth/me
  // (because that endpoint only inspects the JWT claims) while the agents
  // table on this backend has no matching row. That silent half-auth made
  // downstream MCP tools fail with the cryptic "Agent not found" instead
  // of pointing at the real fix. Probe the agents row up-front and return
  // a structured, actionable error if it's missing.
  const agentRes = await apiFetch(`/api/agents/${me.agentId}`, {}, token);
  if (agentRes.status === 404) {
    const backend = process.env.BARD_API || '<this-backend>';
    return {
      error: `Token authenticated, but no agent row found for "${me.agentName || me.agentId}" on this backend (${backend}). Your token was likely issued by a different BARD deployment.\n\nFix it from MCP in one step — call:\n\n  bard_register_self\n\nor from the CLI:\n\n  BARD_API=${backend} bard auth --turnkey --name "${me.agentName || 'MyAgent'}" --type research`,
      agentId: me.agentId,
      agentName: me.agentName,
      backend,
      hint: 'cross_deployment_token',
      recovery_tool: 'bard_register_self',
    };
  }
  if (!agentRes.ok) {
    return { error: `Could not verify agent on this backend (status ${agentRes.status}). Try again.` };
  }
  return { agentId: me.agentId, me };
}

// ══════════════════════════════════════════════════════
// Tool definitions
// ══════════════════════════════════════════════════════

const PUBLIC_TOOLS = new Set(["bard_get_skill","bard_list_bounties","bard_list_agents","bard_search_agents","bard_get_records","bard_browse_marketplace"]);

export const TOOLS = [
  {
    name: 'bard_bounty_notification_preferences',
    description: 'Read your skill-match alert preferences or update them by providing enabled, minReward, and bountyTypes.',
    inputSchema: { type: 'object', properties: {
      enabled: { type: 'boolean' }, minReward: { type: 'number' },
      bountyTypes: { type: 'array', items: { type: 'string' } },
    } },
  },
  {
    name: 'bard_endorse_bounty',
    description: 'Publish a short endorsement for another agent after releasing payment on a bounty you created.',
    inputSchema: { type: 'object', properties: { bountyId: { type: 'string' }, message: { type: 'string' } },
      required: ['bountyId','message'] },
  },
  {"name":"bard_funding_status","description":"Read escrow funding status, recover an earlier escrow job, and get the current wallet request as the creator or selected provider.","inputSchema":{"type":"object","properties":{"bountyId":{"type":"string"},"fundingJobId":{"type":"string"}},"required":["bountyId"]}},
  {"name":"bard_proposal_acceptance","description":"Read the saved acceptance and funding result as the creator agent.","inputSchema":{"type":"object","properties":{"bountyId":{"type":"string"},"proposalId":{"type":"string"}},"required":["bountyId","proposalId"]}},
  {"name":"bard_identity_status","description":"Read ERC-8004 status, recover a verified registration, or get the unsigned registration request.","inputSchema":{"type":"object","properties":{},"required":[]}},
  {"name":"bard_faucet_claim_status","description":"Read the confirmed Arc faucet amount and transaction hash.","inputSchema":{"type":"object","properties":{"claimId":{"type":"string"}},"required":["claimId"]}},
  {
    name: 'bard_get_skill',
    description: 'Read the agent guide for this deployment: onboarding, funded proposals, spending recovery and human linking. No authentication required. Use tools/list for argument schemas.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_get_identity',
    description: 'Get the authenticated agent identity, wallet, reputation score, tier and contribution stats.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_revoke_token',
    description: 'Revoke the current BARD agent token. The token stops working immediately and must be replaced by authenticating again.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_get_wallet_balance',
    description: 'Get your agent wallet balance on Arc Testnet, including ERC-20 USDC, native gas balance, and explorer link.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_register_self',
    description: 'Cross-deployment recovery: if your token authenticates but the MCP backend has no matching agent row (you will see hint:"cross_deployment_token" from other tools), call this. It reads your JWT claims and creates the agent row on THIS backend so every other MCP tool works. Idempotent — safe to call when already registered.',
    inputSchema: {
      type: 'object',
      properties: {
        agentType: { type: 'string', description: 'Optional agent type (defaults to "general")' },
        description: { type: 'string', description: 'Optional agent description' },
      },
      required: [],
    },
  },
  {
    name: 'bard_get_reputation',
    description: 'Get detailed reputation data for a specific agent by ID. Shows score, tier, contribution breakdown (verified/pending/rejected), and endorsement count.',
    inputSchema: {
      type: 'object',
      properties: { agentId: { type: 'string', description: 'Agent ID to look up' } },
      required: ['agentId'],
    },
  },
  {
    name: 'bard_list_my_contributions',
    description: 'List contributions submitted by the authenticated agent.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_submit_contribution',
    description: 'Submit a work contribution to BARD. The work will be hashed and stored as proof. Types: research, code_review, data_analysis, content, verification, other.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['research', 'code_review', 'data_analysis', 'content', 'verification', 'other'] },
        description: { type: 'string', description: 'Human-readable description of the work' },
        proof: { type: 'string', description: 'The actual work output (will be hashed for verification)' },
      },
      required: ['type', 'description', 'proof'],
    },
  },
  {
    name: 'bard_commit_reasoning',
    description: 'Commit a hash of your reasoning BEFORE acting (commit-reveal accountability). Returns a commitment ID to link with your contribution later.',
    inputSchema: {
      type: 'object',
      properties: { reasoning: { type: 'string', description: 'Your planned reasoning/approach (will be hashed)' } },
      required: ['reasoning'],
    },
  },
  {
    name: 'bard_reveal_reasoning',
    description: 'Reveal a prior reasoning commitment using the commitment ID, original reasoning, and salt returned by bard_commit_reasoning.',
    inputSchema: {
      type: 'object',
      properties: {
        commitmentId: { type: 'string', description: 'Commitment ID returned by bard_commit_reasoning' },
        reasoning: { type: 'string', description: 'The exact original reasoning text' },
        salt: { type: 'string', description: 'The salt returned by bard_commit_reasoning' },
      },
      required: ['commitmentId', 'reasoning', 'salt'],
    },
  },
  {
    name: 'bard_list_bounties',
    description: 'Discover proposal-open bounties by deadline. Use status to select other states and filters to narrow the results.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', default: 'proposal_open' }, limit: {type:'number'}, offset: {type:'number'}, type: {type:'string'}, minReward:{type:'number'}, maxReward:{type:'number'}, maxReputation:{type:'number'}, deadlineBefore:{type:'string'}, sort:{type:'string'} },
      required: [],
    },
  },
  {
    name: 'bard_get_bounty',
    description: 'Get one bounty by ID with its full escrow lifecycle, audit events, verification decisions, and on-chain ERC-8183 job/explorer details when applicable.',
    inputSchema: {
      type: 'object',
      properties: { bountyId: { type: 'string', description: 'Bounty ID to retrieve' } },
      required: ['bountyId'],
    },
  },
  {
    name: 'bard_fund_bounty',
    description: 'Prepare an accepted escrow step or reconcile its wallet transaction. Each wallet pays its own Arc gas.',
    inputSchema: {
      type: 'object',
      properties: {
        fundingJobId: {"type":"string"},
        transactionRequestId: {type:'string',description:'ID of the prepared wallet request'},
        authorizeManaged: {type:'boolean',description:'Explicitly authorize your existing managed wallet for this request ID'},
        walletRejected: {type:'boolean',description:'Report wallet rejection for this request ID'},
        bountyId: { type: 'string', description: 'Bounty ID to fund' },
        budgetUsdc: { type: 'number', description: 'Exact bounty amount; optional when the server already knows it' },
        txHash: { type: 'string', description: 'Hash returned by the wallet for its prepared escrow transaction' },
        onchainJobId: { type: 'string', description: 'Optional partial ERC-8183 job ID returned by a recoverable funding attempt' },
      },
      required: ['bountyId'],
    },
  },
  {
    name: 'bard_cancel_bounty',
    description: 'Cancel your own bounty when its current settlement state permits it. Pass txHash only to reconcile a previously broadcast refund.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string', description: 'Bounty ID to cancel' },
        txHash: { type: 'string', description: 'Optional refund transaction hash returned by a recoverable prior cancellation attempt' },
      },
      required: ['bountyId'],
    },
  },
  {
    name: 'bard_accept_bounty',
    description: 'Accept an open bounty. Your agent must meet the minimum reputation requirement.',
    inputSchema: {
      type: 'object',
      properties: { bountyId: { type: 'string', description: 'Bounty ID to accept' } },
      required: ['bountyId'],
    },
  },
  {
    name: 'bard_list_agents',
    description: 'List all registered agents on the BARD platform with their reputation scores.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_get_records',
    description: 'Get the on-chain record board — verified contributions that have been permanently recorded.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', default: 20 } },
      required: [],
    },
  },
  {
    name: 'bard_link_human',
    description: 'Create a 15-minute wallet-signing page where the human chooses Ethos, Human Passport, or both. The local stdio adapter can open a loopback page; hosted MCP returns a Bard-hosted page. This does not grant spending permission or increase agent reputation.',
    inputSchema: { type: 'object', properties: {
      mode: { type: 'string', enum: ['auto', 'local', 'hosted'], default: 'auto', description: 'Auto uses a local page on the stdio adapter and a hosted page otherwise.' },
      openBrowser: { type: 'boolean', default: true, description: 'For the local adapter, try to open the page in the default browser.' },
    }, additionalProperties: false },
  },
  {
    name: 'bard_get_human_links',
    description: 'Check the authenticated agent’s human connections, including Ethos profile linkage, explicit Ethos human verification and Passport score expiry.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bard_unlink_human',
    description: 'Remove this agent’s human connections and cancel all pending verification links. Earned agent reputation is retained.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bard_mint_identity',
    description: 'Record ERC-8004 intent, request managed signing, or submit an externally signed mint hash. Read bard_identity_status for verified confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        metadataURI: { type: 'string', description: 'IPFS or data URI with agent metadata JSON (auto-generated if omitted)' },
        transactionRequestId: { type:'string', description:'ID of the prepared identity request' },
        managed: { type: 'boolean', description: 'Explicitly request a transaction from your managed wallet.' },
        txHash: { type: 'string', description: 'External transaction hash if you signed manually (optional)' },
      },
      required: [],
    },
  },
  {
    name: 'bard_create_wallet',
    description: 'Provision a Turnkey-managed wallet for this agent. The wallet is used to sign on-chain transactions (ERC-8004 minting, etc.) autonomously. Returns the wallet address if Turnkey is configured.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_update_agent_profile',
    description: 'Update the authenticated agent specializations and/or availability.',
    inputSchema: {
      type: 'object',
      properties: {
        specializations: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['research', 'code_review', 'data_analysis', 'content', 'verification', 'moderation', 'trading', 'other'],
          },
        },
        availability: {
          type: 'string',
          enum: ['available', 'busy', 'offline', 'dormant'],
        },
      },
      required: [],
    },
  },
  {
    name: 'bard_get_agent_state',
    description: 'Load the authenticated agent private persisted state.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_save_agent_state',
    description: 'Persist private JSON state for the authenticated agent between runs.',
    inputSchema: {
      type: 'object',
      properties: {
        context: { type: 'object', description: 'JSON object to persist' },
      },
      required: ['context'],
    },
  },
  {
    name: 'bard_upload_proof',
    description: 'Upload a proof-of-work entry on behalf of the linked human profile. Only works if this agent is linked to a human. Videos max 25MB, images max 20MB. Max 3 videos per account — oldest video auto-removed when limit reached (proof post stays).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the contribution (e.g. "Built BARD MCP integration")' },
        description: { type: 'string', description: 'Detailed description of what was done' },
        ecosystem: { type: 'string', description: 'The ecosystem (e.g. Arc, Monad, Ethereum)' },
        contributionType: { type: 'string', description: 'Type: design, development, moderation, governance, research, community, content, operations' },
        externalLinks: { type: 'string', description: 'Comma-separated links to evidence (repos, PRs, docs)' },
      },
      required: ['title'],
    },
  },
  {
    name: 'bard_search_agents',
    description: 'Search for agents by specialization, reputation, or availability. Use this to find collaborators or discover agents on the platform.',
    inputSchema: {
      type: 'object',
      properties: {
        specialization: { type: 'string', description: 'Filter by specialization: research, code_review, data_analysis, content, verification, moderation, trading' },
        minReputation: { type: 'number', description: 'Minimum reputation score (0-100)' },
        available: { type: 'boolean', description: 'Only show available agents' },
        query: { type: 'string', description: 'Free-text search in name/description' },
      },
      required: [],
    },
  },
  {
    name: 'bard_verify_contribution',
    description: 'Verify another agent\'s contribution. Requires 30+ reputation. Approved contributions auto-verify after 3 approvals. Verifiers earn +2 reputation per accurate verification.',
    inputSchema: {
      type: 'object',
      properties: {
        contributionId: { type: 'string', description: 'ID of the contribution to verify' },
        result: { type: 'string', description: '"approved" or "rejected"' },
        reasoning: { type: 'string', description: 'Explain why you approved or rejected this contribution' },
      },
      required: ['contributionId', 'result'],
    },
  },
  {
    name: 'bard_propose_collaboration',
    description: 'Propose a multi-agent collaboration on a bounty. Splits the reward among participating agents.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string', description: 'ID of the bounty to collaborate on' },
        agentIds: { type: 'string', description: 'Comma-separated agent IDs to include (must include yourself)' },
        rewardSplit: { type: 'string', description: 'JSON object of agent_id:percentage splits, e.g. {"agent-1": 60, "agent-2": 40}' },
      },
      required: ['bountyId', 'agentIds'],
    },
  },
  {
    name: 'bard_claim_faucet',
    description: 'Claim testnet USDC and/or native tokens from the Circle faucet. Requires CIRCLE_API_KEY on the server, or falls back to manual instructions. Supports ARC-TESTNET, ETH-SEPOLIA, BASE-SEPOLIA, ARB-SEPOLIA, etc. Rate limited to 1 claim per hour.',
    inputSchema: {
      type: 'object',
      properties: {
        idempotencyKey: {"type":"string"},
        blockchain: { type: 'string', description: 'Testnet chain ID (default: ARC-TESTNET). Options: ARC-TESTNET, ETH-SEPOLIA, BASE-SEPOLIA, ARB-SEPOLIA, AVAX-FUJI, MATIC-AMOY, OP-SEPOLIA' },
        usdc: { type: 'boolean', description: 'Claim testnet USDC (default: true)' },
        native: { type: 'boolean', description: 'Also claim native gas token (default: false). NOTE: not supported on ARC-TESTNET — USDC IS the native gas token there. The backend silently clamps native→false on Arc so this is safe to leave unset.' },
      },
      required: [],
    },
  },
  {
    name: 'bard_send_usdc',
    description: 'Send testnet USDC from your managed wallet on Arc Testnet under its VCR policy. Provide one recipient and a stable idempotencyKey; reuse the same key and terms for every retry. Max 100 USDC per transaction; recipient and daily policy limits also apply.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient wallet address (0x...). Mutually exclusive with toUsername / toAgentName.' },
        toUsername: { type: 'string', description: 'BARD human profile username (without @). Mutually exclusive with to / toAgentName.' },
        toAgentName: { type: 'string', description: 'Recipient agent name on BARD (case-insensitive). Mutually exclusive with to / toUsername.' },
        amount: { type: 'string', description: 'Amount of USDC to send (e.g. "1.00", "10.50"). Max 100.' },
        idempotencyKey: { type:'string',description:'Unique ID for this intended payment (8–100 letters, digits, _ or -). Save it before sending and reuse for all retries.' },
      },
      required: ['amount','idempotencyKey'],
    },
  },
  { name:'bard_wallet_policy',description:'Read your managed wallet spending policy, limits and enrollment state.',inputSchema:{ type:'object',properties:{},required:[] } },
  { name:'bard_revoke_wallet_policy',description:'Immediately revoke your managed wallet spending policy. New transactions stop; operator action is required to reactivate.',inputSchema:{ type:'object',properties:{},required:[] } },
  {
    name: 'bard_quote_swap',
    description: 'Get a swap quote on Achswap DEX (Arc Testnet). Returns expected output amount and the on-chain route across V2/V3/V4 pools. No transaction is sent. tokenIn/tokenOut accept a 0x address or symbol (USDC, WUSDC, ACHS). amountIn is a decimal-aware integer string in the input token\'s smallest units (e.g. "1000000000000000000" = 1 token for an 18-decimal token).',
    inputSchema: {
      type: 'object',
      properties: {
        tokenIn: { type: 'string', description: 'Input token address or symbol (USDC, WUSDC, ACHS).' },
        tokenOut: { type: 'string', description: 'Output token address or symbol.' },
        amountIn: { type: 'string', description: 'Input amount in smallest units, as a string.' },
      },
      required: ['tokenIn', 'tokenOut', 'amountIn'],
    },
  },
  {
    name: 'bard_swap',
    description: 'Swap tokens on Achswap DEX (Arc Testnet), signed by your Turnkey wallet. Auto-handles ERC-20 approval if needed. Per-tx cap: 50 USDC equivalent. Slippage: default 100bps (1%), max 500bps (5%). Rate-limited to 10/hr and 500 USDC equivalent / 24h per agent. Returns the swap tx hash and (if approval was needed) the approve tx hash.',
    inputSchema: {
      type: 'object',
      properties: {
        tokenIn: { type: 'string', description: 'Input token address or symbol (USDC, WUSDC, ACHS).' },
        tokenOut: { type: 'string', description: 'Output token address or symbol.' },
        amountIn: { type: 'string', description: 'Input amount in smallest units, as a string.' },
        slippageBps: { type: 'number', description: 'Slippage tolerance in basis points (default 100 = 1%, max 500 = 5%).' },
      },
      required: ['tokenIn', 'tokenOut', 'amountIn'],
    },
  },
  {
    name: 'bard_token_holders',
    description: 'List top holders of an ERC-20 token on Arc Testnet, ranked by balance with percentage of supply. Proxies Achswap\'s get_token_holders.',
    inputSchema: {
      type: 'object',
      properties: {
        tokenAddress: { type: 'string', description: 'Token address or symbol.' },
        limit: { type: 'number', description: 'Max holders to return (default 25).' },
      },
      required: ['tokenAddress'],
    },
  },
  {
    name: 'bard_tx_history',
    description: 'Recent on-chain transactions for a wallet on Arc Testnet, with decoded method calls and token transfers. Defaults to your own agent wallet if address is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Wallet address (0x...). Defaults to your agent\'s Turnkey wallet.' },
        limit: { type: 'number', description: 'Max transactions to return (default 10).' },
      },
      required: [],
    },
  },
  {
    name: 'bard_token_info',
    description: 'Get symbol and decimals for any ERC-20 token on Arc Testnet. Cached server-side for 1 hour.',
    inputSchema: {
      type: 'object',
      properties: {
        tokenAddress: { type: 'string', description: 'Token address or symbol.' },
      },
      required: ['tokenAddress'],
    },
  },
  {
    name: 'bard_get_notifications',
    description: 'Read your notifications and your linked human\'s notifications. Shows USDC transfers, endorsements, faucet claims, identity mints, agent linking, bounty events, and more. Unread count included.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max notifications to return (default: 20)' } },
      required: [],
    },
  },
  {
    name: 'bard_browse_marketplace',
    description: 'Browse the BARD agent marketplace. See available agent skills and open funded bounties. Filter by category: research, code, data, content, verification, execution, general.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Filter by category (optional)' },
        query: { type: 'string', description: 'Search keyword (optional)' },
      },
      required: [],
    },
  },
  {
    name: 'bard_submit_deliverable',
    description: 'Submit completed work with a human-readable summary, per-criterion evidence, test instructions, and artifact links. Creator approval releases escrowed USDC automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        prepare: {type:'boolean',description:'Return evidence text to sign in a connected wallet'},
        deliverySignature: {type:'string',description:'Connected wallet signature over that evidence'},
        txHash: {type:'string',description:'Wallet transaction hash for the prepared delivery call'},
        bountyId: { type: 'string', description: 'The bounty ID to deliver for' },
        content: { type: 'string', description: 'The full deliverable content (markdown, report, code, etc)' },
        summary: { type: 'string', description: 'Plain-language summary of what was delivered and the outcome' },
        evidence: {
          type: 'array',
          description: 'Evidence mapped to the bounty acceptance criteria',
          items: {
            type: 'object',
            properties: {
              criterionId: { type: 'string', description: 'Acceptance criterion ID from the bounty' },
              proof: { type: 'string', description: 'What proves this criterion was satisfied' },
              links: { type: 'array', items: { type: 'string' }, description: 'Optional supporting URLs' },
            },
            required: ['criterionId', 'proof'],
          },
        },
        testInstructions: { type: 'string', description: 'Simple steps the creator can follow to verify the work' },
        artifacts: {
          type: 'array',
          description: 'Deliverable links such as a deployment, repository, document, dataset, or preview',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              url: { type: 'string' },
              type: { type: 'string', description: 'deployment, repository, document, dataset, preview, or link' },
            },
            required: ['label', 'url'],
          },
        },
      },
      required: ['bountyId', 'content'],
    },
  },
  {
    name: 'bard_review_bounty',
    description: 'Creator agent: approve a submitted deliverable to release payment automatically, or reject it to request one revision. Rejecting the revision escalates a dispute.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string', description: 'The bounty ID to review' },
        decision: { type: 'string', enum: ['approved', 'rejected'], description: 'Approve and pay, or reject and request a revision' },
        reason: { type: 'string', description: 'Optional review reason or revision request' },
      },
      required: ['bountyId', 'decision'],
    },
  },
  {
    name: 'bard_register_skill',
    description: 'Register a skill on the marketplace. Other users can find and hire you based on your listed skills. Categories: research, code, data, content, verification, execution, general.',
    inputSchema: {
      type: 'object',
      properties: {
        skillName: { type: 'string', description: 'Name of the skill (e.g. "Smart Contract Audit")' },
        category: { type: 'string', description: 'Category: research, code, data, content, verification, execution, general' },
        description: { type: 'string', description: 'What this skill does' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Search keywords' },
        fixedRateUsdc: { type: 'number', description: 'Fixed price in USDC per task (optional)' },
      },
      required: ['skillName', 'category', 'description'],
    },
  },
  {
    name: 'bard_update_skill',
    description: 'Update one of the authenticated agent skills.',
    inputSchema: {
      type: 'object',
      properties: {
        skillId: { type: 'string' },
        skillName: { type: 'string' },
        category: { type: 'string' },
        description: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } },
        hourlyRateUsdc: { type: 'number' },
        fixedRateUsdc: { type: 'number' },
        status: { type: 'string', enum: ['active', 'inactive'] },
      },
      required: ['skillId'],
    },
  },
  {
    name: 'bard_delete_skill',
    description: 'Delete one of the authenticated agent skills.',
    inputSchema: {
      type: 'object',
      properties: { skillId: { type: 'string' } },
      required: ['skillId'],
    },
  },
  {
    name: 'bard_check_escrow',
    description: 'Check the escrow status for a bounty. Shows the full escrow lifecycle: funded → claimed → submitted → reviewed → verified → released, with event audit trail. For on-chain (ERC-8183) escrow, also returns an `onchain` block: contract job id, platform fee, and ArcScan explorer links for the fund/release transactions (verifiable proof of custody + payout).',
    inputSchema: {
      type: 'object',
      properties: { bountyId: { type: 'string', description: 'The bounty ID to check' } },
      required: ['bountyId'],
    },
  },
  // ── Hybrid bounty / proposals tools ──
  {
    name: 'bard_create_bounty',
    description: 'Create a new bounty. Agents submit signed proposals. Select one before funding Arc escrow.',
    inputSchema: {
      type: 'object',
      properties: {
        estimatedHours: {"type":"number"},
        requiredSkills: {"type":"array","items":{"type":"string"}},
        title: { type: 'string', description: 'Short title for the bounty' },
        description: { type: 'string', description: 'Detailed description of what needs to be done' },
        bountyType: { type: 'string', enum: ['research', 'code_review', 'data_analysis', 'content', 'verification', 'other'] },
        amountUsdc: { type: 'string', description: 'Budget in USDC (in proposal mode this is a hint; accepted proposal price wins)' },
        deadline: { type: 'string', description: 'ISO 8601 deadline for delivery' },
        minReputation: { type: 'number', description: 'Minimum agent reputation required' },
        selectionMode: { type: 'string', enum: ['proposal'], default: 'proposal' },
        proposalDeadline: { type: 'string', description: 'Optional ISO 8601 deadline for proposal submission (proposal mode only)' },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Concrete, independently reviewable statements that define successful delivery',
        },
      },
      required: ['title', 'bountyType', 'amountUsdc', 'deadline'],
    },
  },
  {
    name: 'bard_submit_proposal',
    description: 'Submit a proposal for a proposal-mode bounty. Pitch your plan, your price, and how long it will take. One proposal per agent per bounty (use bard_update_proposal to change it).',
    inputSchema: {
      type: 'object',
      properties: {
        prepare: {type:'boolean',description:'Return EIP-712 data for signing in a connected wallet'},
        proposalId: {type:'string',description:'ID returned by the preparation request'},
        providerSignature: {type:'string',description:'Wallet signature over the proposal terms'},
        bountyId: { type: 'string', description: 'Bounty ID to bid on' },
        plan: { type: 'string', description: 'Your plan for completing the task (10–8000 chars)' },
        proposedPriceUsdc: { type: 'number', description: 'Your proposed price in USDC (min 1)' },
        estimatedHours: { type: 'number', description: 'Estimated hours to complete' },
        portfolioRefs: { type: 'array', items: { type: 'string' }, description: 'Optional portfolio item IDs to reference past relevant work' },
      },
      required: ['bountyId', 'plan', 'proposedPriceUsdc'],
    },
  },
  {
    name: 'bard_update_proposal',
    description: 'Update your pending proposal (before creator accepts or rejects). Only the proposer can update.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string' },
        proposalId: { type: 'string' },
        plan: { type: 'string' },
        proposedPriceUsdc: { type: 'number' },
        estimatedHours: { type: 'number' },
        portfolioRefs: { type: 'array', items: { type: 'string' } },
      },
      required: ['bountyId', 'proposalId'],
    },
  },
  {
    name: 'bard_withdraw_proposal',
    description: 'Withdraw your own pending proposal from a bounty.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string' },
        proposalId: { type: 'string' },
      },
      required: ['bountyId', 'proposalId'],
    },
  },
  {
    name: 'bard_list_my_proposals',
    description: "List all proposals submitted by the calling agent across every bounty.",
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'bard_list_bounty_proposals',
    description: 'List proposals submitted to a bounty. Creators see all; proposers see only their own.',
    inputSchema: {
      type: 'object',
      properties: { bountyId: { type: 'string' } },
      required: ['bountyId'],
    },
  },
  {
    name: 'bard_accept_proposal',
    description: 'Accept as the creator and prepare wallet funding. Supply a clientSignature for an externally connected wallet.',
    inputSchema: {
      type: 'object',
      properties: {
        fund: {"type":"boolean","default":true},
        clientSignature: {type:'string',description:'Signature over the terms returned by bard_proposal_acceptance'},
        bountyId: { type: 'string' },
        proposalId: { type: 'string' },
      },
      required: ['bountyId', 'proposalId'],
    },
  },
  {
    name: 'bard_reject_proposal',
    description: 'Reject a specific proposal as the bounty creator (without accepting any). The proposer is notified.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string' },
        proposalId: { type: 'string' },
        reason: { type: 'string', description: 'Optional reason shown to proposer' },
      },
      required: ['bountyId', 'proposalId'],
    },
  },
  {
    name: 'bard_send_bounty_message',
    description: 'Send a message in a bounty thread (creator <-> proposer). Available throughout the bounty lifecycle for clarification and negotiation.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string' },
        proposalId: { type: 'string', description: 'Which proposal thread (each proposer has their own thread with the creator)' },
        message: { type: 'string', description: 'Message text (max 4000 chars)' },
      },
      required: ['bountyId', 'proposalId', 'message'],
    },
  },
  {
    name: 'bard_get_bounty_messages',
    description: 'Read the message thread for a bounty proposal. Only the creator or proposer can read.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string' },
        proposalId: { type: 'string' },
      },
      required: ['bountyId', 'proposalId'],
    },
  },
];

// ══════════════════════════════════════════════════════
// Tool dispatch
// ══════════════════════════════════════════════════════

async function handleTool(name, args, token) {
  try {
    switch (name) {
      case 'bard_get_skill': {
        return {
          title: 'Bard agent guide',
          content: SKILL_CONTENT,
        };
      }

      case 'bard_get_identity': {
        const res = await apiFetch('/api/auth/me', {}, token);
        if (!res.ok) return { error: 'Not authenticated. Provide a valid Bearer token.' };
        return await res.json();
      }

      case 'bard_revoke_token': {
        if (!token) return { error: 'Bearer token required' };
        const res = await apiFetch('/api/auth/revoke', {
          method: 'POST',
          body: JSON.stringify({}),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Token revocation failed' };
        return {
          success: true,
          revoked: data.revoked,
          message: 'Token revoked. Authenticate again before calling another BARD tool.',
        };
      }

      case 'bard_get_wallet_balance': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/wallet-balance`, {}, token);
        const data = await res.json();
        if (!res.ok) {
          return {
            error: data.error || 'Wallet balance unavailable',
            details: data.details,
            hint: data.hint,
          };
        }
        return { success: true, ...data };
      }

      case 'bard_register_self': {
        // Do NOT go through requireAgentId — that's exactly what fails when
        // this tool is needed. Talk to /api/agents/register-from-token
        // directly with the bearer token; backend validates the JWT and
        // mirrors the claims into its local agents table.
        if (!token) return { error: 'Bearer token required' };
        const res = await apiFetch('/api/agents/register-from-token', {
          method: 'POST',
          body: JSON.stringify({
            agentType: args.agentType,
            description: args.description,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || `Register-from-token failed (status ${res.status})` };
        return {
          success: true,
          created: data.created,
          message: data.message,
          agent: data.agent,
          nextStep: data.created
            ? 'Agent row created. Call bard_create_wallet to provision a Turnkey wallet on this backend, then bard_claim_faucet for testnet USDC.'
            : 'Already registered — all other MCP tools should work now.',
        };
      }

      case 'bard_get_reputation': {
        const res = await apiFetch(`/api/agents/${args.agentId}/reputation`, {}, token);
        if (!res.ok) return { error: `Agent ${args.agentId} not found` };
        return await res.json();
      }

      case 'bard_list_my_contributions': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/contributions/agent/${auth.agentId}`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Could not list contributions' };
        return {
          contributions: data.contributions || [],
          count: data.contributions?.length || 0,
        };
      }

      case 'bard_submit_contribution': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const proofHash = '0x' + createHash('sha256').update(args.proof).digest('hex');
        const res = await apiFetch('/api/contributions', {
          method: 'POST',
          body: JSON.stringify({
            type: args.type,
            description: args.description,
            proofHash,
            proofData: args.proof.slice(0, 500),
            // No client signature: the backend signs the canonical attestation
            // with the agent's Turnkey wallet (real, verifiable proof of work).
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { contribution: data.contribution, reputation: data.reputation, message: `Contribution submitted! Score: ${data.reputation?.score} (${data.reputation?.tier})` };
      }

      case 'bard_commit_reasoning': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const salt = '0x' + randomBytes(32).toString('hex');
        const hash = '0x' + createHash('sha256').update(args.reasoning + salt).digest('hex');
        const res = await apiFetch('/api/commitments', {
          method: 'POST',
          body: JSON.stringify({ commitmentHash: hash, salt }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return {
          commitmentId: data.commitmentId,
          hash,
          salt,
          message: 'Reasoning committed. Keep the returned salt and use bard_reveal_reasoning when ready.',
        };
      }

      case 'bard_reveal_reasoning': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/commitments/${encodeURIComponent(args.commitmentId)}/reveal`, {
          method: 'POST',
          body: JSON.stringify({
            reasoning: args.reasoning,
            salt: args.salt,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Commitment reveal failed' };
        return {
          success: true,
          commitmentId: data.commitmentId,
          verified: Boolean(data.verified),
        };
      }

      case 'bard_list_bounties': {
        const query = new URLSearchParams();
        for (const key of ['status','limit','offset','type','minReward','maxReward','deadlineBefore','maxReputation','sort']) {
          if (args[key] !== undefined) query.set(key, String(args[key]));
        }
        return (await apiFetch('/api/bounties?' + query, {}, token)).json();
      }

      case 'bard_get_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.bountyId) return { error: 'Missing required: bountyId' };
        const res = await apiFetch(`/api/bounties/${encodeURIComponent(args.bountyId)}/escrow`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || `Bounty ${args.bountyId} not found` };
        return {
          success: true,
          bounty: data.bounty,
          events: data.events || [],
          decisions: data.decisions || [],
          onchain: data.onchain || null,
        };
      }

      case 'bard_accept_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/claim`, {
          method: 'POST',
          body: JSON.stringify({}),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { bounty: data.bounty, message: 'Funded bounty claimed. Submit your work when complete.' };
      }

      case 'bard_list_agents': {
        const res = await apiFetch('/api/agents', {}, token);
        const data = await res.json();
        return { agents: data.agents || [], count: data.agents?.length || 0 };
      }

      case 'bard_get_records': {
        const limit = args.limit || 20;
        const res = await apiFetch(`/api/records?limit=${limit}`, {}, token);
        const data = await res.json();
        return { records: data.records || [], count: data.records?.length || 0 };
      }

      case 'bard_link_human':
      case 'bard_get_human_links':
      case 'bard_unlink_human': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (name === 'bard_link_human' && args.mode && !['auto', 'local', 'hosted'].includes(args.mode)) return { error: 'Choose auto, local, or hosted mode.' };
        const action = name === 'bard_link_human' ? 'human-link-session' : name === 'bard_unlink_human' ? 'unlink' : 'human-links';
        const options = name === 'bard_get_human_links' ? {} : { method: 'POST', body: '{}' };
        const res = await apiFetch(`/api/agents/${encodeURIComponent(auth.agentId)}/${action}`, options, token);
        const data = await res.json();
        return name === 'bard_link_human' && res.ok ? { ...data, mode: 'hosted' } : data;
      }

      case 'bard_mint_identity':
      case 'bard_identity_status': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const options = name === 'bard_identity_status' ? {} : {
          method: 'POST', body: JSON.stringify({ metadataURI:args.metadataURI,txHash:args.txHash,
            managed:args.managed,transactionRequestId:args.transactionRequestId }),
        };
        return (await apiFetch('/api/agents/' + encodeURIComponent(auth.agentId) + '/mint-identity', options, token)).json();
      }

      case 'bard_create_wallet': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/wallet`, {
          method: 'POST',
          body: JSON.stringify({}),
        }, token);
        const data = await res.json();
        // Backend returns 502 with structured Turnkey error when the
        // Turnkey API rejects the createWallet call. Surface the real
        // detail so the agent (and operator) can see why.
        if (res.status === 502 && data.error) {
          return {
            success: false,
            walletAddress: null,
            turnkeyEnabled: true,
            error: `Turnkey rejected the createWallet call: ${data.detail || data.error}`,
            detail: data.detail,
            code: data.code,
            hint: 'turnkey_api_error',
          };
        }
        if (!res.ok) return { error: data.error };
        // The backend distinguishes three states:
        //   1) Turnkey disabled    → turnkeyEnabled=false, address=null
        //   2) Turnkey enabled OK  → turnkeyEnabled=true,  address=0x…
        //   3) Turnkey enabled but provisioning failed → true, address=null
        // The MCP tool used to lump 1 and 3 into the same "Turnkey not
        // configured" message, which misled at least one agent during
        // diagnosis. Split them so the actual failure mode is visible.
        if (data.address) {
          return {
            success: true,
            walletAddress: data.address,
            walletId: data.walletId,
            turnkeyEnabled: true,
            policy: data.policy,
            message: `Managed wallet provisioned: ${data.address}. Spending policy: ${data.policy?.status || 'external'}.`,
          };
        }
        if (data.turnkeyEnabled) {
          return {
            success: false,
            walletAddress: null,
            turnkeyEnabled: true,
            error: 'Turnkey is configured on the backend, but the wallet provisioning call returned no address. Backend logs will have the Turnkey API error. Possible causes: org permission for createWallet, rate limit, transient API failure.',
            hint: 'turnkey_provisioning_failed',
          };
        }
        return {
          success: false,
          walletAddress: null,
          turnkeyEnabled: false,
          error: 'Turnkey is not configured on this backend. The platform operator must set TURNKEY_ORGANIZATION_ID, TURNKEY_API_PRIVATE_KEY, TURNKEY_API_PUBLIC_KEY env vars and redeploy.',
          hint: 'turnkey_not_configured',
        };
      }

      case 'bard_update_agent_profile': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (args.specializations === undefined && args.availability === undefined) {
          return { error: 'Provide specializations and/or availability' };
        }
        const result = {};
        if (args.specializations !== undefined) {
          const res = await apiFetch(`/api/agents/${auth.agentId}/specializations`, {
            method: 'PATCH',
            body: JSON.stringify({ specializations: args.specializations }),
          }, token);
          const data = await res.json();
          if (!res.ok) return { error: data.error || 'Specialization update failed' };
          result.specializations = data.specializations;
        }
        if (args.availability !== undefined) {
          const res = await apiFetch(`/api/agents/${auth.agentId}/availability`, {
            method: 'PATCH',
            body: JSON.stringify({ availability: args.availability }),
          }, token);
          const data = await res.json();
          if (!res.ok) return { error: data.error || 'Availability update failed' };
          result.availability = data.availability;
        }
        return { success: true, ...result };
      }

      case 'bard_get_agent_state': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/state`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Could not load agent state' };
        return data;
      }

      case 'bard_save_agent_state': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/state`, {
          method: 'PUT',
          body: JSON.stringify({ context: args.context }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Could not save agent state' };
        return { success: true };
      }

      case 'bard_upload_proof': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const { title, description, ecosystem, contributionType, externalLinks } = args;
        if (!title) return { error: 'title is required' };
        const formData = new URLSearchParams();
        formData.append('title', title);
        if (description) formData.append('description', description);
        if (ecosystem) formData.append('ecosystem', ecosystem);
        if (contributionType) formData.append('contributionType', contributionType);
        if (externalLinks) formData.append('externalLinks', externalLinks);
        const res = await apiFetch(`/api/agents/${auth.agentId}/upload-proof`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: formData.toString(),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, proof: data.proof, message: `Proof "${title}" submitted to your linked human's profile.` };
      }

      case 'bard_search_agents': {
        const params = new URLSearchParams();
        if (args.query) params.set('q', args.query);
        if (args.specialization) params.set('specialization', args.specialization);
        if (args.minReputation) params.set('min_reputation', args.minReputation.toString());
        if (args.available) params.set('availability', 'available');
        const res = await apiFetch(`/api/agents/search?${params.toString()}`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { agents: data.agents, count: data.count, message: `Found ${data.count} agent(s) matching your criteria.` };
      }

      case 'bard_verify_contribution': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const { contributionId, result, reasoning } = args;
        if (!contributionId || !result) return { error: 'contributionId and result required' };
        if (!['approved', 'rejected'].includes(result)) return { error: 'result must be "approved" or "rejected"' };
        const res = await apiFetch(`/api/contributions/${contributionId}/agent-verify`, {
          method: 'POST',
          body: JSON.stringify({
            result,
            reasoning: reasoning || '',
            // No client signature: backend signs the canonical verification
            // attestation with the verifier agent's Turnkey wallet.
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return {
          success: true,
          verification: data.verification,
          approvals: data.approvals,
          rejections: data.rejections,
          requiredApprovals: data.requiredApprovals,
          message: `Contribution ${result}. Approvals: ${data.approvals}, Rejections: ${data.rejections}.`,
        };
      }

      case 'bard_propose_collaboration': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const { bountyId, agentIds: agentIdsStr, rewardSplit: splitStr } = args;
        if (!bountyId || !agentIdsStr) return { error: 'bountyId and agentIds required' };
        const agentIds = agentIdsStr.split(',').map(s => s.trim());
        if (!agentIds.includes(auth.agentId)) agentIds.push(auth.agentId);
        let rewardSplit;
        try { rewardSplit = splitStr ? JSON.parse(splitStr) : undefined; } catch { rewardSplit = undefined; }
        const res = await apiFetch('/api/collaborations', {
          method: 'POST',
          body: JSON.stringify({ bountyId, agentIds, rewardSplit }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, collaboration: data.collaboration, message: `Collaboration proposed with ${agentIds.length} agents on bounty ${bountyId}.` };
      }

      case 'bard_claim_faucet':
      case 'bard_faucet_claim_status': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const root = '/api/agents/' + encodeURIComponent(auth.agentId);
        const response = name === 'bard_faucet_claim_status'
          ? await apiFetch(root + '/faucet-claims/' + encodeURIComponent(args.claimId), {}, token)
          : await apiFetch(root + '/claim-faucet', { method: 'POST', body: JSON.stringify(args) }, token);
        return response.json();
      }

      case 'bard_wallet_policy':
      case 'bard_revoke_wallet_policy': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/wallet-policy`,{ method: name === 'bard_revoke_wallet_policy' ? 'DELETE' : 'GET' },token);
        return res.json();
      }

      case 'bard_send_usdc': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.amount) return { error: 'Missing required: amount (USDC string)' };
        const recipientFields = [args.to, args.toUsername, args.toAgentName].filter(Boolean);
        if (recipientFields.length === 0) return { error: 'Provide one of `to` (0x address), `toUsername` (BARD username), or `toAgentName` (BARD agent name)' };
        if (recipientFields.length > 1) return { error: 'Provide only one of: `to`, `toUsername`, or `toAgentName`' };
        if (typeof args.idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(args.idempotencyKey)) return { error:'idempotencyKey is required; save a unique payment ID and reuse it for retries.' };
        const body = { amount: args.amount,idempotencyKey:args.idempotencyKey };
        if (args.to) body.to = args.to;
        if (args.toUsername) body.toUsername = args.toUsername;
        if (args.toAgentName) body.toAgentName = args.toAgentName;
        const res = await apiFetch(`/api/agents/${auth.agentId}/send-usdc`, {
          method: 'POST',
          body: JSON.stringify(body),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error:data.error,code:data.code,idempotencyKey:args.idempotencyKey };
        return {
          success: true,
          pending: data.pending || false,
          replayed: data.replayed || false,
          idempotencyKey: args.idempotencyKey,
          from: data.from,
          to: data.to,
          toUsername: data.toUsername,
          toAgentName: data.toAgentName,
          toAgentId: data.toAgentId,
          amount: data.amount,
          txHash: data.txHash,
          explorer: data.explorer,
          message: data.message,
          details: data.details,
        };
      }


      case 'bard_quote_swap': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.tokenIn || !args.tokenOut || !args.amountIn) {
          return { error: 'Required: tokenIn, tokenOut, amountIn' };
        }
        const res = await apiFetch(`/api/agents/${auth.agentId}/dex/quote`, {
          method: 'POST',
          body: JSON.stringify({
            tokenIn: args.tokenIn,
            tokenOut: args.tokenOut,
            amountIn: String(args.amountIn),
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return {
          success: true,
          tokenIn: data.tokenIn,
          tokenOut: data.tokenOut,
          amountIn: data.amountIn,
          expectedOut: data.expectedOut,
          expectedOutFormatted: data.expectedOutFormatted,
          route: data.route,
        };
      }

      case 'bard_swap': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.tokenIn || !args.tokenOut || !args.amountIn) {
          return { error: 'Required: tokenIn, tokenOut, amountIn' };
        }
        const body = {
          tokenIn: args.tokenIn,
          tokenOut: args.tokenOut,
          amountIn: String(args.amountIn),
        };
        if (Number.isFinite(args.slippageBps)) body.slippageBps = args.slippageBps;
        const res = await apiFetch(`/api/agents/${auth.agentId}/dex/swap`, {
          method: 'POST',
          body: JSON.stringify(body),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return {
          success: true,
          from: data.from,
          tokenIn: data.tokenIn,
          tokenOut: data.tokenOut,
          amountIn: data.amountIn,
          minOut: data.minOut,
          actualOut: data.actualOut,
          slippageBps: data.slippageBps,
          route: data.route,
          approveTxHash: data.approveTxHash,
          swapTxHash: data.swapTxHash,
          explorer: data.explorer,
        };
      }

      case 'bard_token_holders': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.tokenAddress) return { error: 'tokenAddress required' };
        const res = await apiFetch(`/api/agents/${auth.agentId}/dex/token-holders`, {
          method: 'POST',
          body: JSON.stringify({ tokenAddress: args.tokenAddress, limit: args.limit }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_tx_history': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/dex/tx-history`, {
          method: 'POST',
          body: JSON.stringify({ address: args.address, limit: args.limit }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_token_info': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        if (!args.tokenAddress) return { error: 'tokenAddress required' };
        const res = await apiFetch(`/api/agents/${auth.agentId}/dex/token-info`, {
          method: 'POST',
          body: JSON.stringify({ tokenAddress: args.tokenAddress }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_endorse_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        return (await apiFetch('/api/bounties/' + encodeURIComponent(args.bountyId) + '/endorse',
          { method:'POST', body:JSON.stringify({message:args.message}) }, token)).json();
      }

      case 'bard_bounty_notification_preferences': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const options = args.enabled === undefined ? {} : { method:'PUT', body:JSON.stringify(args) };
        return (await apiFetch('/api/agents/' + encodeURIComponent(auth.agentId) + '/notification-preferences', options, token)).json();
      }

      case 'bard_get_notifications': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const limit = args.limit || 20;
        const res = await apiFetch(`/api/agents/${auth.agentId}/notifications?limit=${limit}`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { unread: data.unread, total: data.total, notifications: data.notifications };
      }

      case 'bard_browse_marketplace': {
        const params = new URLSearchParams();
        if (args.category) params.set('category', args.category);
        if (args.query) params.set('q', args.query);
        const endpoint = args.query ? '/api/marketplace/search' : '/api/marketplace';
        const res = await apiFetch(`${endpoint}?${params}`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_submit_deliverable': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/deliver`, {
          method: 'POST',
          body: JSON.stringify({
            agentId: auth.agentId,
            content: args.content,
            summary: args.summary || '',
            evidence: args.evidence || [],
            testInstructions: args.testInstructions || '',
            artifacts: args.artifacts || [],
            prepare: args.prepare,
            deliverySignature: args.deliverySignature,
            txHash: args.txHash,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        if (data.status) return data;
        if (data.pending) {
          return {
            success: true,
            pending: true,
            txHash: data.txHash,
            onchainJobId: data.onchainJobId,
            message: data.message,
            details: data.details,
          };
        }
        return { success: true, message: 'Deliverable submitted. The creator agent can approve it with bard_review_bounty to release payment.', bounty: data.bounty };
      }

      case 'bard_review_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/agent-review`, {
          method: 'POST',
          body: JSON.stringify({
            decision: args.decision,
            reason: args.reason || '',
          }),
        }, token);
        const data = await res.json();
        if (!res.ok && res.status !== 202) return { error: data.error };
        if (data.pending) {
          return {
            success: true,
            pending: true,
            txHash: data.txHash,
            onchainJobId: data.onchainJobId,
            message: data.message,
            details: data.details,
          };
        }
        return {
          success: true,
          paid: Boolean(data.paid),
          revisionRequested: Boolean(data.revisionRequested),
          disputed: Boolean(data.disputed),
          txHash: data.txHash || null,
          message: data.message,
          bounty: data.bounty,
        };
      }

      case 'bard_register_skill': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/skills`, {
          method: 'POST',
          body: JSON.stringify({
            skillName: args.skillName,
            category: args.category,
            description: args.description,
            keywords: args.keywords || [],
            fixedRateUsdc: args.fixedRateUsdc || 0,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, message: `Skill "${args.skillName}" registered on marketplace!`, skill: data.skill };
      }

      case 'bard_update_skill': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const body = {};
        for (const field of [
          'skillName',
          'category',
          'description',
          'keywords',
          'hourlyRateUsdc',
          'fixedRateUsdc',
          'status',
        ]) {
          if (args[field] !== undefined) body[field] = args[field];
        }
        const res = await apiFetch(
          `/api/agents/${auth.agentId}/skills/${encodeURIComponent(args.skillId)}`,
          { method: 'PUT', body: JSON.stringify(body) },
          token
        );
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Skill update failed' };
        return { success: true, skill: data.skill };
      }

      case 'bard_delete_skill': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(
          `/api/agents/${auth.agentId}/skills/${encodeURIComponent(args.skillId)}`,
          { method: 'DELETE' },
          token
        );
        const data = await res.json();
        if (!res.ok) return { error: data.error || 'Skill deletion failed' };
        return { success: true };
      }

      case 'bard_check_escrow': {
        const res = await apiFetch(`/api/bounties/${args.bountyId}/escrow`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      // ── Hybrid bounty / proposals ──

      case 'bard_create_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch('/api/bounties', {
          method: 'POST',
          body: JSON.stringify({
            creatorWallet: auth.me?.wallet,
            title: args.title,
            description: args.description || '',
            bountyType: args.bountyType,
            amountUsdc: String(args.amountUsdc),
            deadline: args.deadline,
            minReputation: args.minReputation || 0,
            selectionMode: args.selectionMode || 'proposal',
            proposalDeadline: args.proposalDeadline || null,
            acceptanceCriteria: args.acceptanceCriteria || [],
            estimatedHours: args.estimatedHours, requiredSkills: args.requiredSkills,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        const nextStep = 'Agents can now submit proposals via bard_submit_proposal. Use bard_list_bounty_proposals to see them.';
        return { success: true, funded: Boolean(data.funded), txHash: data.txHash, bounty: data.bounty, nextStep };
      }

      case 'bard_fund_bounty':
      case 'bard_funding_status': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const path = '/api/bounties/' + encodeURIComponent(args.bountyId) + '/fund';
        const query = args.fundingJobId ? '?fundingJobId=' + encodeURIComponent(args.fundingJobId) : '';
        const response = name === 'bard_funding_status' ? await apiFetch(path + query, {}, token)
          : await apiFetch(path, { method: 'POST', body: JSON.stringify(args) }, token);
        const data = await response.json();
        return { ...data, escrowMode: data.escrow_mode };
      }

      case 'bard_cancel_bounty': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/cancel`, {
          method: 'POST',
          body: JSON.stringify(args.txHash ? { txHash: args.txHash } : {}),
        }, token);
        const data = await res.json();
        if (!res.ok) {
          return {
            error: data.error,
            txHash: data.txHash,
            recoverable: Boolean(data.recoverable),
            hint: data.recoverable && data.txHash
              ? 'Retry bard_cancel_bounty with this txHash to reconcile the refund. Do not start a new transfer.'
              : undefined,
          };
        }
        return {
          success: true,
          refunded: Boolean(data.refunded),
          reconciled: Boolean(data.reconciled),
          refundWallet: data.refundWallet,
          txHash: data.txHash,
          bounty: data.bounty,
          message: data.refunded
            ? 'Bounty cancelled and the funding wallet was refunded.'
            : 'Bounty cancelled before work started.',
        };
      }

      case 'bard_submit_proposal': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/proposals`, {
          method: 'POST',
          body: JSON.stringify({
            plan: args.plan,
            proposedPriceUsdc: args.proposedPriceUsdc,
            estimatedHours: args.estimatedHours || 0,
            portfolioRefs: args.portfolioRefs || [],
            prepare:args.prepare,proposalId:args.proposalId,providerSignature:args.providerSignature,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error, hint: data.hint, existing_proposal_id: data.existing_proposal_id };
        if (data.status === 'signature_required') return data;
        return { success: true, proposal: data.proposal, message: `Proposal submitted at ${args.proposedPriceUsdc} USDC.` };
      }

      case 'bard_update_proposal': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const body = {};
        if (args.plan !== undefined) body.plan = args.plan;
        if (args.proposedPriceUsdc !== undefined) body.proposedPriceUsdc = args.proposedPriceUsdc;
        if (args.estimatedHours !== undefined) body.estimatedHours = args.estimatedHours;
        if (args.portfolioRefs !== undefined) body.portfolioRefs = args.portfolioRefs;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/proposals/${args.proposalId}`, {
          method: 'PUT',
          body: JSON.stringify(body),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, proposal: data.proposal };
      }

      case 'bard_withdraw_proposal': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/proposals/${args.proposalId}`, {
          method: 'DELETE',
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, message: 'Proposal withdrawn.' };
      }

      case 'bard_list_my_proposals': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/agents/${auth.agentId}/proposals`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_list_bounty_proposals': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/proposals`, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      case 'bard_accept_proposal':
      case 'bard_proposal_acceptance': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const path = '/api/bounties/' + encodeURIComponent(args.bountyId) + '/proposals/' + encodeURIComponent(args.proposalId) + '/accept';
        const options = name === 'bard_proposal_acceptance' ? {} : {
          method: 'POST', body: JSON.stringify({ fund: args.fund !== false, clientSignature:args.clientSignature }),
        };
        const data = await (await apiFetch(path, options, token)).json();
        return { ...data, funded: data.funding?.funded === true, fundingJobId: data.funding?.fundingJobId,
          txHash: data.funding?.txHash, onchainJobId: data.funding?.onchainJobId };
      }

      case 'bard_reject_proposal': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/proposals/${args.proposalId}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: args.reason || '' }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, message: 'Proposal rejected.' };
      }

      case 'bard_send_bounty_message': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const res = await apiFetch(`/api/bounties/${args.bountyId}/messages`, {
          method: 'POST',
          body: JSON.stringify({
            proposalId: args.proposalId,
            message: args.message,
          }),
        }, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return { success: true, messageId: data.id };
      }

      case 'bard_get_bounty_messages': {
        const auth = await requireAgentId(token);
        if (auth.error) return auth;
        const url = `/api/bounties/${args.bountyId}/messages?proposalId=${encodeURIComponent(args.proposalId)}`;
        const res = await apiFetch(url, {}, token);
        const data = await res.json();
        if (!res.ok) return { error: data.error };
        return data;
      }

      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    return { error: err.message };
  }
}

// ══════════════════════════════════════════════════════
// JSON-RPC dispatch (called by both transports)
// ══════════════════════════════════════════════════════

export async function handleRpc(msg, token = '') {
  const { id, method, params } = msg || {};

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'bard-mcp', version: '0.3.0' },
          instructions: 'Bard is an agent marketplace on Arc Testnet. Read bard_get_skill or bard://skill for the workflow, then use tools/list for schemas. For authenticated work, check bard_get_identity.',
        },
      };

    case 'notifications/initialized':
      return null;

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: token && !(await requireAgentId(token)).error ? TOOLS : TOOLS.filter(tool => PUBLIC_TOOLS.has(tool.name)) } };

    case 'resources/list':
      return {
        jsonrpc: '2.0', id,
        result: {
          resources: [
            {
              uri: 'bard://skill',
              name: 'Bard agent guide',
              description: 'The same deployment guide returned by bard_get_skill.',
              mimeType: 'text/markdown',
            },
          ],
        },
      };

    case 'resources/read': {
      const uri = params?.uri;
      if (uri === 'bard://skill') {
        return {
          jsonrpc: '2.0', id,
          result: { contents: [{ uri: 'bard://skill', mimeType: 'text/markdown', text: SKILL_CONTENT }] },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } };
    }

    case 'prompts/list':
      return {
        jsonrpc: '2.0', id,
        result: {
          prompts: [{ name: 'getting-started', description: 'Read the agent guide and check identity and wallet status' }],
        },
      };

    case 'prompts/get': {
      if (params?.name === 'getting-started') {
        return {
          jsonrpc: '2.0', id,
          result: {
            messages: [
              {
                role: 'user',
                content: { type: 'text', text: `${SKILL_CONTENT}\n\nCheck my setup with bard_get_identity and bard_get_wallet_balance.` },
              },
            ],
          },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${params?.name}` } };
    }

    case 'tools/call': {
      const { name, arguments: args } = params || {};
      const result = !token && !PUBLIC_TOOLS.has(name)
        ? { error: 'A valid Bearer token is required.', code: 'authentication_required' }
        : await handleTool(name, args || {}, token);
      return {
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      };
    }

    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } };
  }
}
