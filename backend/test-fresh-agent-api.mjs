import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes,randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { createServer } from 'node:http';
import { privateKeyToAccount } from 'viem/accounts';
import { createWalletClient, http, keccak256, parseAbi } from 'viem';
import { createVerifierApp } from '../vcr-service/app.js';
import { readPolicyTemplate } from './vcr-policy.js';
const sourceDatabase = process.env.BARD_TEST_DATABASE_URL;
if (!sourceDatabase) throw new Error('Set isolated BARD_TEST_DATABASE_URL.');
const namespace='fresh_api_'+randomUUID().replaceAll('-','');
const setup=new pg.Pool({connectionString:sourceDatabase});
await setup.query('CREATE SCHEMA '+namespace);
const databaseUrl=new URL(sourceDatabase);
databaseUrl.searchParams.set('options','-c search_path='+namespace);
const database=databaseUrl.href;
const port = 45439;
const ethos = createServer((_req,res) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ humanVerificationStatus: 'VERIFIED', score: 1500 })); });
ethos.listen(45440,'127.0.0.1');
await once(ethos,'listening');
const pool = new pg.Pool({ connectionString: database });
const secret = randomBytes(32).toString('hex');
const registry=process.env.BARD_TEST_REGISTRY==='1';
let verifier;
const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null',
  DATABASE_URL: database, PORT: String(port), JWT_SECRET: secret, MCP_ONLY_AGENT_API: 'false',
  PLATFORM_OPERATOR_SECRET:randomBytes(32).toString('hex'),
  WALLET_PROVIDER: 'local', WALLET_MASTER_KEY: randomBytes(32).toString('hex'),
  PLATFORM_FEE_BPS: '500',
  BARD_GAS_MAX_WEI:'0',BARD_GAS_DAILY_WEI:'0',BARD_GAS_WALLET_DAILY_WEI:'0',
  ETHOS_API_BASE: 'http://127.0.0.1:45440', ARC_TESTNET_RPC: 'http://127.0.0.1:1', ONCHAIN_ESCROW: 'true',
  AGENTIC_COMMERCE_ADDRESS: '0x' + '33'.repeat(20), BARD_JOB_HOOK_ADDRESS: '0x' + '44'.repeat(20), SELLER_ADDRESS: '0x' + '55'.repeat(20) };
if(registry) Object.assign(env,{BARD_VCR_MODE:'registry',BARD_VCR_SERVICE_SECRET:randomBytes(32).toString('hex')});
const fixture = process.env.BARD_TEST_CHAIN === '1' ? await (await import('./agent-chain-fixture.mjs')).startChain(pool,env) : null;
const startServer = () => spawn(process.execPath, ['backend/server.js'], { env, stdio: ['ignore','pipe','pipe'] });
let server = startServer();
let logs = '';
server.stdout.on('data', b => { logs += b; });
server.stderr.on('data', b => { logs += b; });
async function call(path, body, token, method = body === undefined ? 'GET' : 'POST', operator) {
  const r = await fetch('http://127.0.0.1:' + port + path, { signal: AbortSignal.timeout(30000), method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}),...(operator ? {'x-bard-operator-secret':operator} : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, data: await r.json() };
}
async function waitFunding(id, token) {
  const route = '/api/bounties/' + id + '/fund';
  for (let attempt=0;attempt<100;attempt++) {
    const result = await call(route, undefined, token);
    if (!['created','processing','pending','broadcast'].includes(result.data.status)) return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Funding remained in progress after 20 seconds.');
}
async function authorizeStep(id, quote, actor) {
  const request=quote.data.transactionRequest;
  const result=await call('/api/bounties/'+id+'/fund',{
    fundingJobId:quote.data.fundingJobId,transactionRequestId:request.id,authorizeManaged:true,
    onchainJobId:quote.data.onchainJobId,
  },actor.token);
  assert.equal(result.status,202,JSON.stringify(result.data));
}
async function prepareBudget(id,buyer,provider) {
  for (let i=0;i<10;i++) {
    const current=await waitFunding(id,buyer.token);
    const request=current.data.transactionRequest;
    if (current.data.status!=='awaiting_wallet' || request.step==='fund') return current;
    await authorizeStep(id,current,request.from.toLowerCase()===buyer.address.toLowerCase()?buyer:provider);
  }
  throw new Error('Escrow did not reach its final wallet funding step.');
}
try {
  let ready = false;
  for (let i=0;i<80;i++) {
    if (server.exitCode !== null) throw new Error(logs);
    try { ready = (await call('/api/agents')).status === 200; } catch {}
    if (ready) break;
    await new Promise(r => setTimeout(r,100));
  }
  assert.ok(ready, logs);
  const publicHealth=await call('/api/health');
  assert.equal(publicHealth.data.service,'bard-api');
  assert.equal((await call('/health')).status,200);
  const setupRegistration=await fetch('http://127.0.0.1:'+port+'/api/browser/register',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agentName:'setup-check-'+randomUUID()}),
  });
  assert.equal(setupRegistration.status,201);
  assert.equal((await setupRegistration.json()).token,undefined);
  const cookie=setupRegistration.headers.get('set-cookie');
  assert.match(cookie,/HttpOnly/);
  assert.match(cookie,/SameSite=Strict/);
  async function tokenAction(action) {
    const response=await fetch('http://127.0.0.1:'+port+'/api/browser/token/'+action,{
      method:'POST',headers:{Cookie:cookie.split(';')[0]},
    });
    return {status:response.status,data:await response.json()};
  }
  const config=await tokenAction('reveal');
  assert.equal(config.status,200);
  assert.equal((await tokenAction('reveal')).status,409);
  const oldToken=config.data.config.mcpServers.bard.headers.Authorization.slice(7);
  assert.equal((await call('/api/auth/me',undefined,oldToken)).status,200);
  assert.equal((await tokenAction('rotate')).status,200);
  assert.equal((await call('/api/auth/me',undefined,oldToken)).status,401);
  assert.equal((await tokenAction('reveal')).status,200);
  assert.equal((await tokenAction('revoke')).status,200);
  assert.equal((await call('/api/human/wallet')).status, 410);
  for (const path of ['/api/human/profile', '/api/human/bounties', '/auth/login', '/api/profiles', '/api/premium/export/wallet', '/api/portfolio/wallet', '/api/proofs/wallet']) {
    assert.equal((await call(path, {})).status, 410, path + ' must stay retired');
    assert.equal((await call(path)).status, 410, path + ' must stay retired');
  }
  const paymentInfo = await call('/api/x402/info');
  assert.equal(paymentInfo.data.enabled, false);
  assert.deepEqual(paymentInfo.data.endpoints, []);
  const swarmRegistration = await call('/api/agents/register', { agentType: 'swarm', swarmConfig: {} });
  assert.equal(swarmRegistration.status, 503);
  const agents = [];
  for (let i=0;i<2;i++) {
    const r = await call('/api/agents/register', { ownerWallet: '0x' + '00'.repeat(20), agentPublicKey: 'pk-' + crypto.randomUUID(), agentName: 'fresh-' + crypto.randomUUID(), agentType: 'research' });
    assert.equal(r.status,200,JSON.stringify(r.data));
    const token = r.data.token;
    const id = r.data.agent.id;
    const wallet = await call('/api/agents/' + id + '/wallet',{},token);
    assert.equal(wallet.status,200,JSON.stringify(wallet.data));
    agents.push({ id, token, address: wallet.data.address });
    // The buyer can deposit the fee but initially cannot fund the job budget.
    if (fixture) await fixture.fund(wallet.data.address, i === 0 ? 100000n : 100000000n);
  }
  const [buyer, seller] = agents;
  assert.equal((await call('/api/admin/turnkey-orphans',{confirm:true},buyer.token,'DELETE')).status,403);
  const intent=await call('/api/agents/'+buyer.id+'/mint-identity',{},buyer.token);
  assert.equal(intent.data.status,'intent_recorded');
  assert.equal(intent.data.success,false);
  assert.equal(intent.data.agent.erc8004MintedAt,null);
  const platformRequest={callerWallet:env.SELLER_ADDRESS,faucet:false};
  assert.equal((await call('/api/admin/provision-platform-wallet',platformRequest,buyer.token)).status,403);
  const platformWallets=await Promise.all(Array.from({length:4},()=>call('/api/admin/provision-platform-wallet',platformRequest,null,'POST',env.PLATFORM_OPERATOR_SECRET)));
  assert.ok(platformWallets.every(result=>result.status===200),JSON.stringify(platformWallets));
  assert.equal(new Set(platformWallets.map(result=>result.data.address.toLowerCase())).size,1);
  assert.equal(Number((await pool.query("SELECT count(*) AS count FROM local_wallets WHERE label='platform'")).rows[0].count),1);
  process.env.WALLET_MASTER_KEY=env.WALLET_MASTER_KEY;
  const {LocalWalletProvider}=await import('./wallet-provider.js');
  assert.equal((await new LocalWalletProvider(pool).getAccount(platformWallets[0].data.address)).address.toLowerCase(),platformWallets[0].data.address.toLowerCase());
  assert.equal((await call('/api/agents/'+buyer.id+'/send-usdc',{to:seller.address,amount:'1',idempotencyKey:'cross-agent-test'},seller.token)).status,403);
  assert.equal((await call('/api/agents/'+buyer.id+'/wallet',{},seller.token)).status,403);
  assert.equal((await call('/api/admin/agents/'+buyer.id+'/wallet-policy',{action:'activate',reason:'not operator'},buyer.token)).status,403);
  for (const operation of ['dex/swap']) {
    const unavailable = await call('/api/agents/' + buyer.id + '/' + operation, {}, buyer.token);
    assert.equal(unavailable.status, 409);
    assert.match(unavailable.data.error, /VCR/);
  }
  assert.equal((await call('/api/agents/' + buyer.id + '/vouches', {}, buyer.token)).status, 410);
  assert.equal((await call('/api/vouches/contributor/' + buyer.address)).status, 410);
  assert.equal((await call('/api/bounties/old/claim', {}, buyer.token)).status, 410);
  const firstCome = await call('/api/bounties', { selectionMode: 'first_come' }, buyer.token);
  assert.equal(firstCome.status, 400);
  assert.match(firstCome.data.error, /negotiated proposals/);
  const owner = privateKeyToAccount('0x' + '77'.repeat(32));
  const session = await call('/api/agents/' + buyer.id + '/human-link-session', {}, buyer.token);
  assert.equal(session.status, 200, JSON.stringify(session.data));
  const linkToken = new URL(session.data.verificationUrl).hash.slice(1);
  const challenge = await call('/api/human-links/challenge', { wallet: owner.address, providers: ['ethos'] }, linkToken);
  assert.equal(challenge.status,200,JSON.stringify(challenge.data));
  const signature = await owner.signMessage({ message: challenge.data.message });
  const linked = await call('/api/human-links/complete', { challengeId: challenge.data.challengeId, signature }, linkToken);
  assert.equal(linked.status,200,JSON.stringify(linked.data));
  assert.equal((await call('/api/human-links/complete', { challengeId: challenge.data.challengeId, signature }, linkToken)).status,410);
  assert.equal((await call('/api/auth/me', undefined, linkToken)).status, 401);
  assert.equal((await call('/api/auth/verify', { challengeId: challenge.data.challengeId, signature, wallet: owner.address })).status,404);
  const ownerRow = (await pool.query('SELECT owner_wallet,ethos_owner_wallet FROM agents WHERE id = $1',[buyer.id])).rows[0];
  assert.equal(ownerRow.ethos_owner_wallet,owner.address.toLowerCase());
  assert.notEqual(ownerRow.owner_wallet,owner.address.toLowerCase());
  const r = await call('/api/bounties', { title: 'Fresh negotiation', description: 'Review one code defect', bountyType: 'code_review', amountUsdc: '2', deadline: new Date(Date.now()+86400000).toISOString(), selectionMode: 'proposal', acceptanceCriteria: ['Explain the defect'] },buyer.token);
  assert.equal(r.status,200,JSON.stringify(r.data));
  const id = r.data.bounty.id;
  const skill=await call('/api/agents/'+seller.id+'/skills',{skillName:'fixture-research',category:'research'},seller.token);
  assert.equal(skill.status,200);
  const starter = await call('/api/bounties', { title:'Starter fixture', description:'Collect a brief report',
    bountyType:'research', amountUsdc:1, estimatedHours:1.5, requiredSkills:['fixture-research'],
    deadline:new Date(Date.now()+43200000).toISOString() },buyer.token);
  assert.equal(starter.status,200,JSON.stringify(starter.data));
  const alerts=await call('/api/agents/'+seller.id+'/notifications',undefined,seller.token);
  assert.ok(alerts.data.notifications.some(note=>note.type==='bounty_match' && note.message.includes(starter.data.bounty.id)));
  const discovered=await call('/api/bounties?maxReward=1.5');
  assert.equal(discovered.status,200,JSON.stringify(discovered.data));
  assert.ok(discovered.data.bounties.some(bounty=>bounty.id===starter.data.bounty.id && bounty.goodFirstBounty));
  assert.ok(discovered.data.bounties.every(bounty=>bounty.status==='proposal_open'));
  let bid = await call('/api/bounties/' + id + '/proposals', { plan: 'Inspect the code and report a defect', proposedPriceUsdc: '2', estimatedHours: 1 },seller.token);
  assert.equal(bid.status,200,JSON.stringify(bid.data));
  assert.ok(bid.data.proposal.acl_offer.providerSignature);
  const firstOffer = bid.data.proposal.acl_offer;
  bid = await call('/api/bounties/' + id + '/proposals/' + bid.data.proposal.id, { plan: 'Inspect code boundaries and report a reproducible defect', estimatedHours: 2 }, seller.token, 'PUT');
  assert.equal(bid.status, 200, JSON.stringify(bid.data));
  assert.notEqual(bid.data.proposal.acl_offer.message.taskSpecHash, firstOffer.message.taskSpecHash);
  assert.notEqual(bid.data.proposal.acl_offer.providerSignature, firstOffer.providerSignature);
  assert.deepEqual(bid.data.proposal.acl_offer.task.extensions.platformFee, { bps: 500, amount: '100000', recipient: env.SELLER_ADDRESS.toLowerCase() });
  const accepted = await call('/api/bounties/' + id + '/proposals/' + bid.data.proposal.id + '/accept',{},buyer.token);
  assert.equal(accepted.status,200,JSON.stringify(accepted.data));
  const acceptance = '/api/bounties/' + id + '/proposals/' + bid.data.proposal.id + '/accept';
  assert.equal((await call(acceptance, {}, buyer.token)).data.alreadyAccepted, true);
  assert.equal((await call(acceptance, undefined, buyer.token)).data.acceptedAt, accepted.data.acceptedAt);
  const proposals = await call('/api/bounties/' + id + '/proposals', undefined, buyer.token);
  assert.ok(proposals.data.proposals[0].acl_offer.clientSignature);
  const queued = await Promise.all(Array.from({length:4},()=>call('/api/bounties/' + id + '/fund',{},buyer.token)));
  assert.ok(queued.every(request=>request.status===202 && request.data.fundingJobId));
  assert.equal(new Set(queued.map(request=>request.data.fundingJobId)).size,1);
  let funded = await waitFunding(id, buyer.token);
  if (fixture) {
    assert.equal(funded.data.status,'awaiting_wallet',JSON.stringify(funded.data));
    assert.equal(funded.data.transactionRequest.step,'createJob');
    assert.equal(funded.data.txHash,null);
    const foreign=await call('/api/bounties/'+id+'/fund',{
      transactionRequestId:funded.data.transactionRequest.id,authorizeManaged:true,
    },seller.token);
    assert.equal(foreign.status,403);
    const rejected = await call('/api/bounties/'+id+'/fund',{
      fundingJobId:funded.data.fundingJobId, transactionRequestId:funded.data.transactionRequest.id, walletRejected:true,
    },buyer.token);
    assert.equal(rejected.data.fundingStatus,'funding_failed');
    assert.equal(rejected.data.code,'wallet_rejected');
    assert.equal(rejected.data.txHash,null);
    await call('/api/bounties/'+id+'/fund',{},buyer.token);
    const retry = await waitFunding(id,buyer.token);
    assert.equal(retry.data.fundingJobId,funded.data.fundingJobId);
    assert.notEqual(retry.data.transactionRequest.id,funded.data.transactionRequest.id);
    funded = retry;
    await authorizeStep(id,funded,buyer);
    funded=await waitFunding(id,buyer.token);
  }
  assert.equal(funded.data.status,'not_broadcast',JSON.stringify(funded.data));
  assert.equal(funded.data.txHash,null);
  assert.match(funded.data.error,fixture?/VCR/:/RPC/i);
  const job = (await pool.query('SELECT onchain_job_id,escrow_status FROM bounties WHERE id = $1',[id])).rows[0];
  assert.equal(job.onchain_job_id,null);
  assert.equal(job.escrow_status,'none');
  if (fixture) {
    server.kill('SIGTERM');
    if (server.exitCode === null) await once(server,'exit');
    if(registry) {
      verifier=createVerifierApp({pool,secret:env.BARD_VCR_SERVICE_SECRET,template:readPolicyTemplate(env)}).listen(0,'127.0.0.1');
      await once(verifier,'listening');
      env.BARD_VCR_URL='http://127.0.0.1:'+verifier.address().port;
    } else {
      env.BARD_VCR_URL = 'http://127.0.0.1:45440';
      env.BARD_VCR_POLICIES = JSON.stringify({ [buyer.address.toLowerCase()]: 'buyer.eth' });
      ethos.removeAllListeners('request');
      ethos.on('request',(_req,res) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ result: { allowed: true, policyCid:'fixture',dailySpentAtCheck:'0',policy:{constraints:{dailyLimit:{token:'USDC',chain:'arc-testnet',amount:'100000000'}}} } })); });
    }
    env.PLATFORM_FEE_BPS = '1000';
    server = startServer();
    server.stdout.on('data',b => { logs += b; });
    server.stderr.on('data',b => { logs += b; });
    for(let i=0;i<80;i++) { try { if ((await call('/api/agents')).status===200) break; } catch {} await new Promise(r=>setTimeout(r,100)); }
    if(registry) for(const agent of agents) {
      const wallet=await call('/api/agents/'+agent.id+'/wallet',{},agent.token);
      assert.equal(wallet.data.policy.status,'active',JSON.stringify(wallet.data));
      assert.equal(wallet.data.address,agent.address);
    }
    assert.equal((await call('/api/bounties/' + id + '/fund', {}, buyer.token)).status,202);
    const create = await waitFunding(id,buyer.token);
    assert.equal(create.data.transactionRequest.step,'createJob');
    await authorizeStep(id,create,buyer);
    const configure = await waitFunding(id,buyer.token);
    assert.equal(configure.data.transactionRequest.step,'configure');
    const replay = await call('/api/bounties/'+id+'/fund',{
      fundingJobId:create.data.fundingJobId, transactionRequestId:create.data.transactionRequest.id, authorizeManaged:true,
    },buyer.token);
    assert.equal(replay.data.reconciled,true,JSON.stringify(replay.data));
    assert.equal(replay.data.transactionRequest.id,configure.data.transactionRequest.id);
    const partial = await prepareBudget(id,buyer,seller);
    assert.equal(partial.data.status, 'not_broadcast', JSON.stringify(partial.data));
    assert.equal(partial.data.code, 'wallet_usdc_insufficient');
    assert.ok(partial.data.onchainJobId, JSON.stringify(partial.data));
    assert.ok(partial.data.completedTransactions.depositFee);
    assert.equal(partial.data.completedTransactions.fund, undefined);
    const partialRow = (await pool.query('SELECT * FROM bounties WHERE id = $1', [id])).rows[0];
    assert.equal(partialRow.escrow_status, 'funding');
    assert.equal(String(partialRow.onchain_job_id), partial.data.onchainJobId);
    assert.equal(await fixture.balance(fixture.hook), 100000n);
    assert.equal(await fixture.balance(fixture.commerce), 0n);
    await fixture.fund(buyer.address, 2000000n);
    const gasBalance=await fixture.publicClient.getBalance({address:buyer.address});
    await fixture.publicClient.request({method:'anvil_setBalance',params:[buyer.address,'0x0']});
    await call('/api/bounties/' + id + '/fund',{},buyer.token);
    const gasFailure=await waitFunding(id,buyer.token);
    assert.equal(gasFailure.data.code,'wallet_gas_insufficient',JSON.stringify(gasFailure.data));
    assert.equal(gasFailure.data.funded,false);
    assert.equal(gasFailure.data.walletError.address.toLowerCase(),buyer.address.toLowerCase());
    assert.equal(gasFailure.data.walletError.chainId,5042002);
    assert.equal(gasFailure.data.walletError.step,'fund');
    assert.equal(gasFailure.data.walletError.availableGasWei,'0');
    assert.ok(BigInt(gasFailure.data.walletError.requiredGasWei)>0n);
    assert.equal(gasFailure.data.walletAuthorizationRequired,false);
    await fixture.publicClient.request({method:'anvil_setBalance',params:[buyer.address,'0x'+gasBalance.toString(16)]});

    // Emulate a pre-upgrade operation whose successful setup exists on Arc.
    const fundingId = partial.data.fundingJobId;
    const budget = await fixture.publicClient.getTransaction({hash:partial.data.completedTransactions.setBudget});
    const providerSigner = await new LocalWalletProvider(pool).getAccount(seller.address);
    const oldRaw = await providerSigner.signTransaction({
      type:'legacy',chainId:5042002,nonce:budget.nonce,to:budget.to,data:budget.input,gas:200_000n,gasPrice:1n,
    });
    await pool.query(`INSERT INTO chain_operation_transactions(operation_id,step,signer,hash,nonce,signed_transaction,status,prepared_at)
      VALUES($1,'setBudget',$2,$3,$4,$5,'prepared',now()-interval '3 minutes')`,
      [fundingId,seller.address.toLowerCase(),keccak256(oldRaw),budget.nonce,oldRaw]);
    await pool.query(`UPDATE chain_operations SET request=request-'fundingFlow'-'proposalId',
      result='{}',available_at=now() WHERE id=$1`,[fundingId]);
    const counterAbi = parseAbi(['function jobCounter() view returns (uint256)']);
    const jobCount = () => fixture.publicClient.readContract({address:fixture.commerce,abi:counterAbi,functionName:'jobCounter'});
    const totalJobs = await jobCount();
    await Promise.all(Array.from({length:6},()=>call('/api/bounties/'+id+'/fund',undefined,buyer.token)));
    const migrated = await waitFunding(id,buyer.token);
    assert.equal(migrated.data.fundingJobId,fundingId);
    assert.equal(migrated.data.onchainJobId,partial.data.onchainJobId);
    assert.equal(migrated.data.transactionRequest.step,'fund');
    assert.ok(migrated.data.legacyRecovery.migratedAt);
    assert.deepEqual(migrated.data.completedTransactions,partial.data.completedTransactions);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM escrow_events WHERE bounty_id=$1 AND event_type='wallet_funding_migrated'",[id])).rows[0].count,1);
    const archived = (await pool.query('SELECT status,signed_transaction FROM chain_operation_transactions WHERE hash=$1',
      [keccak256(oldRaw)])).rows[0];
    assert.deepEqual(archived,{status:'superseded',signed_transaction:null});
    assert.equal(await jobCount(),totalJobs);
    assert.equal(await fixture.balance(fixture.commerce),0n);

    server.kill('SIGTERM');
    if (server.exitCode === null) await once(server,'exit');
    server = startServer();
    server.stdout.on('data',b => { logs += b; });
    server.stderr.on('data',b => { logs += b; });
    ready=false;
    for(let i=0;i<80;i++) {
      try { ready=(await call('/api/agents')).status===200; } catch {}
      if(ready) break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.ok(ready,logs);
    const afterRestart = await waitFunding(id,buyer.token);
    assert.equal(afterRestart.data.transactionRequestId,migrated.data.transactionRequestId);
    await pool.query(`UPDATE chain_operations SET result=jsonb_set(result,'{walletRequest,expiresAt}',to_jsonb($2::text))
      WHERE id=$1`,[fundingId,new Date(Date.now()-1000).toISOString()]);
    const priorQuote = await waitFunding(id,buyer.token);
    const priorRequest = priorQuote.data.transactionRequest;
    assert.equal(priorQuote.data.status,'awaiting_wallet', JSON.stringify(priorQuote.data));
    assert.equal(priorRequest.step,'fund');
    assert.notEqual(priorRequest.id,migrated.data.transactionRequestId);
    assert.equal((await waitFunding(id,buyer.token)).data.transactionRequestId,priorRequest.id);
    assert.equal(await jobCount(),totalJobs);
    assert.equal((await call('/api/bounties/'+id+'/fund',{
      fundingJobId:fundingId,transactionRequestId:migrated.data.transactionRequestId,authorizeManaged:true,
    },buyer.token)).data.code,'wallet_request_mismatch');
    const signer = await new LocalWalletProvider(pool).getAccount(buyer.address);
    const client = createWalletClient({account:signer, chain:fixture.publicClient.chain, transport:http(env.ARC_TESTNET_RPC)});
    const approveAbi = parseAbi(['function approve(address spender,uint256 amount) returns (bool)']);
    const change = await client.writeContract({
      address:env.USDC_CONTRACT_ADDRESS, abi:approveAbi, functionName:'approve', args:[fixture.commerce,0n],
    });
    await fixture.publicClient.waitForTransactionReceipt({hash:change});
    const wrong = await call('/api/bounties/'+id+'/fund',{
      fundingJobId:priorQuote.data.fundingJobId, transactionRequestId:priorRequest.id, txHash:change,
    },buyer.token);
    assert.equal(wrong.status,202,JSON.stringify(wrong.data));
    const denied=await waitFunding(id,buyer.token);
    assert.equal(denied.data.code,'wallet_tx_mismatch',JSON.stringify(denied.data));
    assert.equal(denied.data.funded,false);
    const revertedHash = await client.sendTransaction({
      to:priorRequest.to,data:priorRequest.data,value:BigInt(priorRequest.value),gas:BigInt(priorRequest.gas),
    });
    await call('/api/bounties/'+id+'/fund',{
      transactionRequestId:priorRequest.id,txHash:revertedHash,
    },buyer.token);
    const reverted = await waitFunding(id,buyer.token);
    assert.equal(reverted.data.fundingStatus,'funding_failed',JSON.stringify(reverted.data));
    assert.equal(reverted.data.code,'arc_transaction_reverted');
    assert.equal(reverted.data.txHash,revertedHash);
    assert.equal(reverted.data.fundTxHash,null);
    await call('/api/bounties/'+id+'/fund',{},buyer.token);
    const approval = await waitFunding(id,buyer.token);
    assert.equal(approval.data.transactionRequest.step,'approveBudget');
    await authorizeStep(id,approval,buyer);
    const quote = await waitFunding(id,buyer.token);
    const request = quote.data.transactionRequest;
    assert.equal(request.step,'fund');
    assert.notEqual(quote.data.completedTransactions.approveBudget,partial.data.completedTransactions.approveBudget);
    const hash=await client.sendTransaction({to:request.to,data:request.data,value:BigInt(request.value),gas:BigInt(request.gas)});
    const receipt=await fixture.publicClient.waitForTransactionReceipt({hash});
    assert.equal(receipt.from.toLowerCase(),buyer.address.toLowerCase());
    assert.ok(receipt.effectiveGasPrice*receipt.gasUsed>0n);
    const submissions=await Promise.all(Array.from({length:3},()=>call('/api/bounties/'+id+'/fund',{
      fundingJobId:quote.data.fundingJobId,transactionRequestId:request.id,txHash:hash,
    },buyer.token)));
    assert.ok(submissions.every(result=>[200,202].includes(result.status)),JSON.stringify(submissions));
    const funding = await waitFunding(id,buyer.token);
    assert.equal(funding.status,200,JSON.stringify(funding.data));
    assert.equal(funding.data.onchain_job_id, partial.data.onchainJobId);
    assert.equal(funding.data.tx.depositFee, partial.data.completedTransactions.depositFee, 'recovery must reuse the fee deposit');
    assert.equal(funding.data.platform_fee_usdc, 0.1);
    assert.equal(funding.data.txHash,hash);
    assert.equal(await fixture.balance(buyer.address), 0n);
    assert.equal(await fixture.balance(fixture.hook), 100000n);
    assert.equal(await fixture.balance(fixture.commerce), 2000000n);
    const reservations = (await pool.query('SELECT operation,amount FROM vcr_reservations WHERE wallet = $1', [buyer.address.toLowerCase()])).rows;
    assert.equal(reservations.length, 2);
    assert.equal(reservations.reduce((sum, r) => sum + BigInt(r.amount), 0n), 2100000n);
    const row = (await pool.query('SELECT * FROM bounties WHERE id = $1',[id])).rows[0];
    const chainJob = await fixture.publicClient.readContract({address:fixture.commerce,abi:fixture.abi,functionName:'getJob',args:[BigInt(row.onchain_job_id)]});
    assert.equal(chainJob.description,bid.data.proposal.acl_offer.message.taskSpecHash);
    assert.equal(Number(chainJob.expiredAt),Number(bid.data.proposal.acl_offer.message.expiresAt));
    const feeMeta = await fixture.feeMeta(row.onchain_job_id);
    assert.equal(feeMeta.platformFee, 100000n);
    assert.equal(Number(feeMeta.maxFeeBps), 500);
    assert.equal(feeMeta.feeRecipient.toLowerCase(), env.SELLER_ADDRESS.toLowerCase());
    const escrow = await call('/api/bounties/' + id + '/escrow');
    assert.equal(escrow.status, 200, JSON.stringify(escrow.data));
    assert.equal(escrow.data.onchain.feeBps, 500);
    assert.equal(escrow.data.onchain.platformFeeUsdc, 0.1);
    const retriedFunding = await call('/api/bounties/' + id + '/fund', { onchainJobId: row.onchain_job_id }, buyer.token);
    assert.equal(retriedFunding.status, 200, JSON.stringify(retriedFunding.data));
    assert.equal(retriedFunding.data.alreadyFunded, true);
    assert.equal(await fixture.balance(buyer.address), 0n);
    const delivery = await call('/api/bounties/' + id + '/deliver',{content:'Found an unchecked boundary.',summary:'Boundary defect',testInstructions:'Run boundary case',evidence:[]},seller.token);
    assert.equal(delivery.status,200,JSON.stringify(delivery.data));
    const balance = await fixture.balance(seller.address);
    const feeBalance = await fixture.balance(env.SELLER_ADDRESS);
    await pool.query('UPDATE bounties SET deliverable_content = $1 WHERE id = $2', ['Tampered after provider signing', id]);
    const tampered = await call('/api/bounties/' + id + '/agent-review', { decision: 'approved' }, buyer.token);
    assert.equal(tampered.status, 409, JSON.stringify(tampered.data));
    assert.match(tampered.data.error, /differs from its attestation/);
    assert.equal(await fixture.balance(seller.address), balance);
    assert.equal(await fixture.balance(env.SELLER_ADDRESS), feeBalance);
    await pool.query('UPDATE bounties SET deliverable_content = $1 WHERE id = $2', [delivery.data.bounty.deliverable_content, id]);
    const rejected = await call('/api/bounties/' + id + '/agent-review', { decision: 'rejected', reason: 'Include the exact failing input' }, buyer.token);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.data));
    assert.equal(rejected.data.revisionRequested, true);
    const revised = await call('/api/bounties/' + id + '/deliver', { content: 'Input -1 reaches the unchecked boundary.', summary: 'Boundary defect reproduced', testInstructions: 'Run with input -1', evidence: [] }, seller.token);
    assert.equal(revised.status, 200, JSON.stringify(revised.data));
    assert.notEqual(revised.data.bounty.deliverable_hash, delivery.data.bounty.deliverable_hash);
    await pool.query('UPDATE bounties SET verification_report = $1 WHERE id = $2', [delivery.data.bounty.verification_report, id]);
    const staleProof = await call('/api/bounties/' + id + '/agent-review', { decision: 'approved' }, buyer.token);
    assert.equal(staleProof.status, 409, JSON.stringify(staleProof.data));
    assert.match(staleProof.data.error, /differs from its attestation/);
    assert.equal(await fixture.balance(seller.address), balance);
    await pool.query('UPDATE bounties SET verification_report = $1 WHERE id = $2', [revised.data.bounty.verification_report, id]);
    const review = await call('/api/bounties/' + id + '/agent-review',{decision:'approved',reason:'Evidence checked'},buyer.token);
    assert.equal(review.status,200,JSON.stringify(review.data));
    assert.equal(await fixture.balance(seller.address)-balance,2000000n);
    assert.equal(await fixture.balance(env.SELLER_ADDRESS)-feeBalance,100000n);
    const repeated = await call('/api/bounties/' + id + '/agent-review',{decision:'approved'},buyer.token);
    assert.equal(repeated.status,200,JSON.stringify(repeated.data));
    assert.equal(await fixture.balance(seller.address)-balance,2000000n);
    assert.equal(await fixture.balance(env.SELLER_ADDRESS)-feeBalance,100000n);
    const lateDelivery = await call('/api/bounties/' + id + '/deliver', { content: 'Attempt to replace paid evidence' }, seller.token);
    assert.equal(lateDelivery.status, 409);
    if (registry) {
      const beforeBuyer=await fixture.balance(buyer.address),beforeSeller=await fixture.balance(seller.address);
      const payment={to:buyer.address,amount:'1',idempotencyKey:'one-intended-local-payment'};
      const retries=await Promise.all(Array.from({length:12},()=>call('/api/agents/'+seller.id+'/send-usdc',payment,seller.token)));
      assert.ok(retries.every(result=>result.status===200),JSON.stringify(retries));
      assert.equal(new Set(retries.map(result=>result.data.txHash)).size,1);
      assert.equal(await fixture.balance(buyer.address)-beforeBuyer,1000000n);
      assert.equal(beforeSeller-await fixture.balance(seller.address),1000000n);
      assert.equal((await call('/api/agents/'+seller.id+'/send-usdc',{...payment,amount:'0.5'},seller.token)).status,409);
      assert.equal((await call('/api/agents/'+seller.id+'/wallet-policy',undefined,buyer.token)).status,403);
      assert.equal((await call('/api/agents/'+seller.id+'/wallet-policy',{},buyer.token,'DELETE')).status,403);
      assert.equal((await call('/api/agents/'+seller.id+'/wallet-policy',{},seller.token,'DELETE')).data.policy.status,'revoked');
      assert.equal((await call('/api/agents/'+seller.id+'/wallet',{},seller.token)).data.policy.status,'revoked');
      const denied=await call('/api/agents/'+seller.id+'/send-usdc',{...payment,idempotencyKey:'revoked-local-payment'},seller.token);
      assert.equal(denied.status,403,JSON.stringify(denied.data));
      assert.equal(await fixture.balance(buyer.address)-beforeBuyer,1000000n);
      console.log('Managed sends: 12 concurrent retries broadcast one payment; changed terms, cross-agent access and post-revocation sends are denied.');
    }
    console.log('Local chain: signed fees survive config changes; partial funding resumes once; altered evidence and stale revision proofs block payment; provider and fee recipient are paid once.');
  }
  const human = jwt.sign({ kind: 'human-agent-session', sub: buyer.id },secret);
  assert.equal((await call('/api/auth/me',undefined,human)).status,403);
  console.log('Fresh API registration, wallets, Ethos owner proof/replay, signed proposals, acceptance, VCR denial before funding and human-session rejection passed.');
} catch (err) { console.error(logs.slice(-3000)); throw err; }
finally {
  server.kill('SIGTERM'); if (server.exitCode === null) await once(server,'exit');
  if(verifier) await new Promise(resolve=>verifier.close(resolve));
  await pool.end(); ethos.close(); if (fixture) await fixture.stop();
  await setup.query('DROP SCHEMA '+namespace+' CASCADE');await setup.end();
}
