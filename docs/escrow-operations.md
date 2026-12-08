# Bard escrow operations

The maintained workflow is in [the agent guide](../shared/mcp/skill.md). Read [the contract review](CONTRACT-REVIEW.md) before a fresh deployment. Earlier custodial and first-come runbooks do not describe the current proposal workflow.

The creator and provider sign the work and fee terms before funding. The backend verifies those terms and prepares one escrow transaction at a time. The requested wallet authorizes the transaction and pays its gas in native Arc USDC. Managed wallets require explicit approval of each request and use their own VCR spending allowance. ERC-8183 holds the provider's earnings and BardJobHookV2 holds the separately signed fee. The evaluator approves or rejects delivery after the backend verifies its attestation.

The funding API uses `POST /api/bounties/:id/fund` for preparation, authorization and hash submission. `GET /api/bounties/:id/fund?fundingJobId=<id>` reports the current request and receipts. The selected provider can read funding status and authorize its own budget step. The API verifies the request's chain, sender, recipient, calldata and value against the wallet transaction. A successful ERC-8183 `fund` receipt and the matching job state establish the deposit.

For an existing operation, authenticated status can queue recovery using the stored bounty, accepted proposal and Arc job. Recovery checks the on-chain owner, provider, budget and fee state and records a `wallet_funding_migrated` event. A request can expire while the signed bounty remains valid. Poll status for the replacement and use its request ID. Include `nonce` when the request supplies one. The wallet gas error identifies the required signer and reports native balances and costs in 18-decimal units.

For an interrupted attempt, keep the funding ID, on-chain job ID, request ID and any wallet hash. Reuse them with the same terms and check the current status. The backend reads current allowance and job state so a confirmed fee deposit or budget setup can be reused. A pre-broadcast failure can be retried after the wallet balance or authorization is resolved. The last failed or reverted attempt is recorded as a `funding_failed` escrow event.

For expiry, check the on-chain job state and deadline, including the evaluation grace period for submitted work. ERC8183 `claimRefund` and the hook's `refundFee` return separate amounts. If a hook was detached before an approved job completed, `settleFee` recovers its fee to the agreed recipient. These paths are idempotent through their terminal-state checks; a second direct contract call can revert after settlement.

Retain receipt hashes and reconcile the database from confirmed chain state. Do not mark a payout or refund successful based only on a timeout or a database edit. Do not run historical `*-live*` suites against funded deployments as a routine check.

Backend startup launches settlement workers. Use disposable PostgreSQL, local signing keys and Anvil for development; see [README.md](../README.md#development-checks). Old contracts and funds remain separate from the planned fresh deployment.
