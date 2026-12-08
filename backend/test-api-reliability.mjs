import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { createPublicClient, encodeAbiParameters, encodeEventTopics, parseAbi, parseAbiItem } from 'viem';
import { ARC_CHAIN, ARC_CHAIN_ID, arcRpcUnavailable, createArcRpc } from './arc-rpc.js';
import { mountHealthRoutes } from './api-health.js';
import { faucetCredit, matchAcknowledgedDrip } from './faucet-service.js';
import { describeIdentity, recoverIdentityRegistration, verifyRegistration } from './identity-service.js';
import { publicBounty, reviewThreshold } from './agent-market.js';
import { handleRpc } from '../shared/mcp/index.js';

const wallet = '0x' + '12'.repeat(20);
const other = '0x' + '34'.repeat(20);
const hash = '0x' + '56'.repeat(32);

test('Arc validates the chain, then fails over for balances, ERC-20 calls and gas estimates', async () => {
  const calls = [];
  const rpc = createArcRpc({ urls: ['https://first.invalid','https://wrong-chain.invalid','https://arc.example'],
    fetchFn: async (url, request) => {
      const { id, method } = JSON.parse(request.body);
      const host = new URL(url).hostname;
      calls.push([host, method]);
      if (host === 'first.invalid') throw new Error('connection failed with a private URL');
      const results = { eth_chainId: host === 'wrong-chain.invalid' ? '0x1' : '0x4cef52',
        eth_getBalance: '0x112210f47de98115',
        eth_call: '0x' + '1000000'.toString(16).padStart(64,'0'), eth_estimateGas: '0x2900' };
      return Response.json({ id, jsonrpc:'2.0', result:results[method] });
    } });
  const client = createPublicClient({ chain: ARC_CHAIN, transport:rpc.transport });
  assert.equal(await client.getBalance({ address:wallet }), 1234567890123456789n);
  const balanceAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);
  assert.equal(await client.readContract({ address:other, abi:balanceAbi, functionName:'balanceOf', args:[wallet] }), 0x1000000n);
  assert.equal(await client.estimateGas({ account:wallet, to:other, data:'0x' }), 0x2900n);
  assert.deepEqual(calls.filter(([host])=>host==='wrong-chain.invalid'), [['wrong-chain.invalid','eth_chainId']]);
  assert.equal((await rpc.health()).chainId, ARC_CHAIN_ID);
  assert.equal((await rpc.health()).provider, 'fallback');
});

test('Arc outage produces an explicit, credential-free error and an unhealthy probe', async () => {
  const rpc = createArcRpc({ urls:['https://arc.example/key-would-be-here'], fetchFn:async () => new Response('', {status:429}) });
  const client = createPublicClient({chain:ARC_CHAIN,transport:rpc.transport});
  await assert.rejects(client.getBalance({address:wallet}), error => arcRpcUnavailable(error) && !String(error).includes('key-would-be-here'));
  assert.equal((await rpc.health()).status,'unavailable');
});

test('liveness skips dependencies and readiness bounds simultaneous slow database probes', async () => {
  const app = express();
  let checks = 0;
  mountHealthRoutes(app, { rpc:{health:async()=>({status:'unavailable'})}, checkDatabase: () => { checks++; return new Promise(()=>{}); } });
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    const start = performance.now();
    assert.equal((await fetch(url + '/api/health')).status,200);
    assert.equal(checks,0);
    assert.ok(performance.now()-start<750);
    const responses = await Promise.all([fetch(url+'/api/health/ready'),fetch(url+'/api/health/ready')]);
    assert.ok(responses.every(res=>res.status===503));
    assert.equal(checks,1);
    assert.ok(performance.now()-start<2700);
  } finally { server.close(); }
});

test('credited faucet amount requires the right sender, wallet, block and successful receipt', () => {
  const tx = { hash, from:other, to:wallet, value:20_000_000_000_000_000_000n, input:'0x' };
  const receipt = { status:'success', blockNumber:40n, transactionHash:hash, logs:[] };
  const senders = new Set([other]);
  assert.equal(faucetCredit(tx,receipt,wallet,39n,senders),'20');
  assert.equal(faucetCredit(tx,receipt,wallet,41n,senders),null);
  assert.equal(faucetCredit(tx,{...receipt,status:'reverted'},wallet,39n,senders),null);
  assert.equal(faucetCredit(tx,receipt,other,39n,senders),null);
});

test('an acknowledged Circle claim can reconcile one standard Arc drip from a rotated sender', () => {
  const item={hash, to:{hash:wallet}, value:'20000000000000000000', raw_input:'0x', block_number:45};
  assert.equal(matchAcknowledgedDrip([item],wallet,40n),hash);
  assert.equal(matchAcknowledgedDrip([item,{...item,hash:'0x'+'ff'.repeat(32)}],wallet,40n),null);
  assert.equal(matchAcknowledgedDrip([item],wallet,50n),null);
  assert.equal(matchAcknowledgedDrip([{...item,value:'19'}],wallet,40n),null);
});

test('identity confirmation requires the expected registry event, URI and owner', () => {
  const registry='0x8004A818BFB912233c491871b3d84c89A494BD9e';
  const event=parseAbiItem('event Registered(uint256 indexed agentId, string agentURI, address indexed owner)');
  const uri='ipfs://onboarding-proof';
  const topics=encodeEventTopics({abi:[event],eventName:'Registered',args:{agentId:2n,owner:wallet}});
  const receipt={status:'success',from:wallet,to:registry,logs:[{address:registry,topics,
    data:encodeAbiParameters([{type:'string'}],[uri])}]};
  assert.equal(verifyRegistration(receipt,wallet,uri),'2');
  assert.equal(verifyRegistration(receipt,wallet,'ipfs://wrong'),null);
  assert.equal(verifyRegistration(receipt,other,uri),null);
  assert.equal(verifyRegistration({...receipt,status:'reverted'},wallet,uri),null);
});

test('identity recovery uses a verified wallet receipt and current registry ownership', async () => {
  const registry='0x8004A818BFB912233c491871b3d84c89A494BD9e';
  const uri='ipfs://recoverable-registration';
  const event=parseAbiItem('event Registered(uint256 indexed agentId, string agentURI, address indexed owner)');
  const topics=encodeEventTopics({abi:[event],eventName:'Registered',args:{agentId:2n,owner:wallet}});
  const receipt={status:'success',from:wallet,to:registry,logs:[{address:registry,topics,
    data:encodeAbiParameters([{type:'string'}],[uri])}]};
  const deps={client:{getTransactionCount:async()=>1,readContract:async()=>wallet},receiptFor:async()=>receipt,
    history:async()=>[{hash,from:{hash:wallet},to:{hash:registry}}]};
  assert.deepEqual(await recoverIdentityRegistration({wallet,uri},deps),{hash,receipt});
  assert.equal(await recoverIdentityRegistration({wallet,uri:'ipfs://wrong'},deps),null);
  await assert.rejects(recoverIdentityRegistration({wallet,uri,storedHash:hash},{
    ...deps,client:{readContract:async()=>other},
  }), {code:'identity_registry_owner_mismatch'});
  const op={id:'registration-intent',status:'intent_recorded',request:{uri},result:{}};
  assert.equal(describeIdentity(op,{owner_wallet:wallet}).transactionRequest,null);
  const prepared=describeIdentity({...op,result:{registryChecked:true}},{owner_wallet:wallet});
  assert.equal(prepared.walletAuthorizationRequired,true);
  assert.equal(prepared.transactionRequest.from,wallet);
  assert.equal(prepared.transactionRequest.chainId,ARC_CHAIN_ID);
  assert.equal(prepared.transactionRequestId,op.id);
  assert.equal(prepared.success,false);
});

test('discovery and review thresholds are based on saved evidence', () => {
  assert.deepEqual([0,2,3,5,6].map(reviewThreshold),[1,1,2,2,3]);
  assert.equal(publicBounty({amount_usdc:'1.5',estimated_hours:'1.5'}).goodFirstBounty,true);
  assert.equal(publicBounty({amount_usdc:'2',estimated_hours:'1.5'}).goodFirstBounty,false);
  assert.equal(publicBounty({amount_usdc:'1',estimated_hours:null}).goodFirstBounty,false);
  assert.equal(publicBounty({escrow_status:'funding',operation_status:'gas_estimation_failed'}).fundingStatus,'funding_failed');
});

test('public MCP discovery excludes authenticated and operator tools', async () => {
  const catalog=(await handleRpc({id:1,method:'tools/list'})).result.tools.map(tool=>tool.name);
  assert.ok(catalog.includes('bard_list_bounties'));
  assert.ok(!catalog.includes('bard_mint_identity'));
  assert.ok(!catalog.includes('bard_cleanup_orphans'));
  const response=await handleRpc({id:2,method:'tools/call',params:{name:'bard_cleanup_orphans',arguments:{}}});
  assert.equal(JSON.parse(response.result.content[0].text).code,'authentication_required');
  const authenticated=await handleRpc({id:3,method:'tools/call',params:{name:'bard_cleanup_orphans',arguments:{}}},'unused-agent-token');
  assert.match(JSON.parse(authenticated.result.content[0].text).error,/Unknown tool/);
});
