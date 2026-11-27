/** Packaged process-kill fixture: actual buyer/store/signing, mocked service and chain.
 * No real funds or network. Two cuts: settlement response and receipt response.
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuntimeStore, writePrivateAtomic, writeNewPrivate } from './store.js';
import { DelegatedWallet } from './wallet.js';
import { BuyerRuntime } from './buyer.js';
import { canonical, sha256 } from './common.js';
import { NETWORK, USDC } from '../payments.js';

type Input = { taskId: string; merchantId: string; offerId: string; operationId: string; receiptId: string; delegation: string; now: number };
type Ledger = { payments: number; receipts: number; payment?: string; key?: string; operationId?: string; receiptId?: string };
const origin = 'https://fixture.invalid', transaction = '0x' + 'a'.repeat(64), proof = 'b'.repeat(64);
const result = Buffer.from('{"fixture":"process-recovery"}');
const resultHash = sha256(result);
const seller = '0x1111111111111111111111111111111111111111';
async function child(directory: string, cut: string, restarted: boolean) {
  const input: Input = JSON.parse(readFileSync(join(directory, 'input.json'), 'utf8'));
  let now = input.now + (restarted ? 121000 : 0); // Explicit fixture clock expires the dead process's 120s lease.
  const store = new RuntimeStore(join(directory, 'owner'));
  const readLedger = (): Ledger => JSON.parse(readFileSync(join(directory, 'ledger.json'), 'utf8'));
  const saveLedger = (value: Ledger) => writePrivateAtomic(join(directory, 'ledger.json'), value);
  const wallet = new DelegatedWallet(store, { balance: async () => 1000000n, confirmTransfer: async transfer => {
    assert.equal(transfer.transaction, transaction); assert.equal(transfer.to, seller); assert.equal(transfer.amount, '10000');
    assert.equal(readLedger().payments, 1);
  } }, () => now);
  const terms = { merchantId: input.merchantId, offerId: input.offerId, version:'1.0.0', title:'Recovery fixture', description:'Mock only',
    payee:seller, network:NETWORK as typeof NETWORK, asset:USDC, amountAtomic:'10000', contentType:'application/json' as const,
    artifact: { algorithm:'sha256-private-proof-v1' as const, commitment:sha256(Buffer.concat([Buffer.from('402mob.artifact-commitment.v1\n'), Buffer.from(proof,'hex'), result])), sizeUpperBound:1024 } };
  const task = {kind:'prepared_artifact' as const, id:input.taskId, merchantId:input.merchantId, offerId:input.offerId, termsHash:sha256(canonical(terms)), maxPriceUSDC:'0.01'};
  const checkout = `/v1/merchants/${input.merchantId}/offers/${input.offerId}/checkout`;
  const requirement = {scheme:'exact',network:NETWORK,amount:'10000',asset:USDC,payTo:seller,maxTimeoutSeconds:300,extra:{name:'USD Coin',version:'2'}};
  const hold = async (point: string) => {
    if (restarted || cut !== point) return;
    process.send!({ type:'cut', taskId:input.taskId, ...readLedger() });
    await new Promise(() => { setInterval(() => {}, 1000); });
  };
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname, headers = new Headers(init?.headers);
    if (path === checkout) {
      const signed = headers.get('PAYMENT-SIGNATURE');
      if (!signed) return new Response('{}', {status:402, headers:{'PAYMENT-REQUIRED':Buffer.from(JSON.stringify({x402Version:2,resource:{url:origin+checkout,mimeType:'application/json'},accepts:[requirement]})).toString('base64')}});
      const ledger=readLedger(), key=headers.get('Idempotency-Key')!;
      assert.equal(key, 'runtime_artifact_' + input.taskId);
      if (ledger.payment) { assert.equal(signed,ledger.payment); assert.equal(key,ledger.key); }
      else saveLedger({...ledger,payments:ledger.payments+1,payment:signed,key,operationId:input.operationId});
      await hold('payment');
      return new Response(result, {status:200, headers:{'Content-Type':'application/json','X-402Mob-Operation':input.operationId,'X-402Mob-Artifact-Proof':proof,
        'PAYMENT-RESPONSE':Buffer.from(JSON.stringify({success:true,network:NETWORK,transaction,payer:wallet.address})).toString('base64')}});
    }
    if (path === `/v1/operations/${input.operationId}/delivery-receipt-challenges`) {
      const id='c'.repeat(64), expiresAt=new Date(now+120000).toISOString();
      const message=['402Mob delivery receipt authorization',`Origin: ${origin}`,`Operation: ${input.operationId}`,`Wallet: ${wallet.address.toLowerCase()}`,`Result SHA-256: ${resultHash}`,'Action: delivery:accepted',`Nonce: ${id}`,`Expires: ${expiresAt}`,"This signature records the payer wallet's delivery acknowledgment. It does not authorize a payment or certify work quality."].join('\n');
      return Response.json({id,expiresAt,message});
    }
    if (path === `/v1/operations/${input.operationId}/delivery-receipts`) {
      const ledger=readLedger(); if (!ledger.receiptId) saveLedger({...ledger, receipts:ledger.receipts+1,receiptId:input.receiptId});
      await hold('receipt');
      return Response.json({receipt:{id:input.receiptId,operationId:input.operationId,payer:wallet.address,resultHash,verdict:'accepted'}});
    }
    throw Error('Unexpected fixture route: '+path);
  };
  try {
    const buyer = new BuyerRuntime(wallet, fetcher);
    buyer.catalog.inspect = async () => ({terms,termsHash:task.termsHash});
    buyer.create(input.delegation, task); // Exact retained task, including on restart.
    for(let i=0;i<10;i++) {
      const job=await buyer.tick(task.id);
      assert.notEqual(job.status,'needs_attention',job.error ?? '');
      if(job.status==='complete') break;
      now+=1001;
    }
    const view=buyer.view(task.id,input.delegation);
    assert.equal(view.status,'complete'); assert.equal(view.receiptRecorded,true); assert.equal(view.operationId,input.operationId);
    assert.equal(wallet.reservation(task.id)?.status,'settled');
    const ledger=readLedger(); assert.equal(ledger.payments,1); assert.equal(ledger.receipts,1);
    process.send!({type:'complete', taskId:task.id,operationId:view.operationId,receiptId:ledger.receiptId,payments:ledger.payments,receipts:ledger.receipts});
  } finally { store.close(); process.disconnect?.(); }
}
async function runCase(cut: string) {
  const directory=mkdtempSync(join(tmpdir(),'402mob-recovery-proof-'));
  let running: ReturnType<typeof fork> | undefined;
  const run = async (restart: boolean): Promise<Record<string,unknown>> => {
    running=fork(fileURLToPath(import.meta.url),['--child',directory,cut,restart?'restart':'first'],{stdio:['ignore','ignore','pipe','ipc'],execArgv:[]});
    const proc=running; let errors=''; proc.stderr!.on('data',chunk=>errors+=chunk);
    return await new Promise((resolve,reject)=> {
      let received: Record<string,unknown> | undefined;
      const timer=setTimeout(()=>{proc.kill('SIGKILL'); reject(Error('Fixture timed out: '+errors));},20000);
      proc.on('message',message=> { received=message as Record<string,unknown>; if(received.type==='cut') proc.kill('SIGKILL'); });
      proc.on('error',error=>{clearTimeout(timer);reject(error);});
      proc.on('exit',(code,signal)=>{clearTimeout(timer); if(received && (restart?code===0:signal==='SIGKILL')) resolve(received); else reject(Error('Fixture child failed: '+errors));});
    });
  };
  try {
    const store=new RuntimeStore(join(directory,'owner'),'wallet');
    DelegatedWallet.initialize(store,{origin,maxTotalUSDC:null});
    const wallet=new DelegatedWallet(store,{balance:async()=>1000000n,confirmTransfer:async()=>{}});
    const delegation=wallet.grant({name:'Mock recovery fixture'},randomUUID()).id;
    store.close();
    const input:Input={taskId:randomUUID(),merchantId:randomUUID(),offerId:randomUUID(),operationId:randomUUID(),receiptId:randomUUID(),delegation,now:Date.now()};
    writeNewPrivate(join(directory,'input.json'),input); writeNewPrivate(join(directory,'ledger.json'),{payments:0,receipts:0});
    const before=await run(false), after=await run(true);
    assert.equal(before.taskId,after.taskId); assert.equal(before.operationId,after.operationId);
    if(cut==='receipt') assert.equal(before.receiptId,after.receiptId);
    return {cut, signal:'SIGKILL', before:{taskId:before.taskId,operationId:before.operationId,receiptId:before.receiptId??null},after};
  } finally {
    if(running && running.exitCode===null && running.signalCode===null) {const exited=once(running,'exit');running.kill('SIGKILL');await exited;}
    rmSync(directory,{recursive:true,force:true});
  }
}
if(process.argv[2]==='--child') await child(process.argv[3]!,process.argv[4]!,process.argv[5]==='restart');
else console.log(JSON.stringify({passed:true,scope:'actual buyer process SIGKILL; mocked catalog, settlement, chain and receipt service; no mainnet transfer; fixture clock advances 121 seconds on restart',cases:[await runCase('payment'),await runCase('receipt')]},null,2));
