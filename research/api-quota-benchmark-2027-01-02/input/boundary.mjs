import {createTestHarness} from 'wrangler'
import assert from 'node:assert/strict'
const root=process.cwd(), original=globalThis.fetch
const harness=createTestHarness({root,workers:[{config:{name:'local',main:root+'/scripts/fixtures/cost-replay-worker.ts',compatibility_date:'2026-08-25',vars:{API_HOST:'cost-replay.invalid',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock',DAILY_READ_LEASE_MODE:'off'},durable_objects:{bindings:[{name:'API_GATEWAY_LIMITER',class_name:'ApiGatewayRateLimiter'}]},migrations:[{tag:'v1',new_sqlite_classes:['ApiGatewayRateLimiter']}]}}]})
try{
 await harness.listen()
 const worker=harness.getWorker()
 const env=await worker.getEnv()
 let user_id='',auth=0,accounting=0,unexpected=0
 globalThis.fetch=async input=>{
   const rpc=new URL(input.url??input).pathname.split('/').at(-1)
   if(rpc==='authenticate_api_token'){
     auth++
     return Response.json({token_id:'token',user_id,permissions:['WP'],game_mode:'pvp',note:null,is_active:true,usage_count:0,last_used_at:null,created_at:null,expires_at:null,tier:'free'})
   }
   if(rpc==='record_api_gateway_accounting'){accounting++;return new Response(null,{status:204})}
   unexpected++
   return new Response(null,{status:500})
 }
 const post=async status=>{
   const t=performance.now()
   const res=await worker.fetch('https://cost-replay.invalid/progress/level/0',{method:'POST',headers:{Authorization:'Bearer PVP_mock','User-Agent':'Quota/1.0'}})
   await res.text()
   assert.equal(res.status,status);assert.equal(res.headers.get('X-RateLimit-Remaining'),'0')
   assert.ok(res.headers.has('replay-do-requests'))
   return {ms:performance.now()-t,do:Number(res.headers.get('replay-do-requests'))}
 }
 const times=[]
 for(let i=0;i<45;i++){
   user_id='local-'+i
   const ns=env.API_GATEWAY_LIMITER
   const stub=ns.get(ns.idFromName('daily-write:'+user_id))
   for(let j=0;j<10;j++){
     const res=await stub.fetch('https://rate-limit',{method:'POST',body:JSON.stringify({windowSec:86400,limit:100,anchor:'utc-day',cost:j===9?9:10})})
     const v=await res.json()
     assert.equal(v.remaining,j===9?1:90-j*10)
   }
   const last=await post(400);assert.equal(last.do,1)
   const denied=await post(429)
   if(i>=5)times.push(denied)
 }
 assert.deepEqual([auth,accounting,unexpected],[90,90,0])
 times.sort((a,b)=>a.ms-b.ms)
 console.log(JSON.stringify({n:times.length,do:times.reduce((s,x)=>s+x.do,0),p50:times[19].ms,p95:times[37].ms,auth,accounting}))
} finally {await harness.close();globalThis.fetch=original}
