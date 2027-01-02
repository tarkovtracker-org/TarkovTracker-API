import assert from 'node:assert/strict'
import {createTestHarness} from 'wrangler'
import {setTimeout as delay} from 'node:timers/promises'
const harness=createTestHarness({root:process.cwd(),workers:[{configPath:'./wrangler.toml',vars:{API_HOST:'local.invalid'},secrets:{SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock',SUPABASE_ANON_KEY:'mock'}}]})
const original=globalThis.fetch, bad=[]
const results={}
let uid, writes, reads, commits, calls, fail, hold, block, start, missing, downstream, auth, mode
let group=0; const fresh=(id)=>{group+=16;uid=id; writes=reads=auth=0; commits=[]; calls=[]; fail=hold=block=start=missing=downstream=false; mode='pvp'}
const json=(data,status=200)=>Response.json(data,{status})
const mock=async(input,init)=>{
 const url=new URL(input instanceof Request?input.url:input)
 const rpc=url.pathname.split('/').at(-1)
 if(url.hostname!=='db.invalid'){bad.push(url.href);return json(null,500)}
 if(rpc.startsWith('authenticate_api_token')){
   auth++
   const v2=rpc.endsWith('_v2')
   if(v2&&missing)return json({code:'PGRST202'},404)
   return json({token_id:'token-'+mode,user_id:uid,permissions:['GP','WP'],game_mode:mode,note:null,is_active:true,usage_count:0,last_used_at:null,created_at:null,expires_at:null,tier:'free',...v2&&{daily_reads:reads,daily_writes:writes,usage_day:new Date().toISOString().slice(0,10)}})
 }
 if(rpc==='record_api_gateway_accounting'){
   const body=JSON.parse(await (input instanceof Request?input.clone():new Response(init.body)).text())
   calls.push(body)
   if(hold)await hold.promise
   if(fail)return json(null,500)
   commits.push(body);writes+=body.p_writes;reads+=body.p_reads
   return new Response(null,{status:204})
 }
 if(rpc==='merge_progress_data'){
   if(block){start.resolve(); await block.promise}
   return downstream?json(null,500):new Response('1')
 }
 if(rpc==='get_active_season_number')return json(1)
 bad.push(url.href);return json(null,500)
}
const until=async f=>{for(let i=0;i<300;i++){if(f())return;await delay(10)}throw Error('did not settle '+JSON.stringify({uid,auth,writes,reads,bad,calls:calls.length}))}
try{
 await harness.listen()
 globalThis.fetch=mock
 const worker=harness.getWorker()
 const send=async(path='/progress/level/0',signal)=>{
   const res=await worker.fetch('https://local.invalid'+path,{method:path==='/token'?'GET':'POST',headers:{Authorization:'Bearer '+({pvp:'PVP',pve:'PVE',seasonal:'SZN'}[mode])+'_fixture','User-Agent':'synthetic/1.0','CF-Connecting-IP':'192.0.2.'+(group+Math.floor(auth/100))},signal})
   await res.text()
   return [res.status,res.headers.get('X-RateLimit-Remaining')]
 }
 const fill=async(id,n=99,read=false)=>{
   fresh(id);missing=true
   for(let i=0;i<n;i+=16){
     const batch=await Promise.all(Array.from({length:Math.min(n-i,16)},()=>send(read?'/token':undefined)))
     assert.ok(batch.every(x=>x[0]===(read?200:400)),JSON.stringify([uid,batch,bad]))
   }
   await until(()=>commits.length===n);assert.equal(read?reads:writes,n);missing=false
 }
 for(const read of [false,true]){
   const n=read?999:99
   await fill(read?'burst-read':'burst-write',n,read)
   hold=Promise.withResolvers()
   const burst=await Promise.all(Array.from({length:16},()=>send(read?'/token':undefined)))
   await until(()=>calls.length===n+16)
   hold.resolve();await until(()=>commits.length===n+16)
   results[uid]={admitted:burst.filter(x=>x[0]===(read?200:400)).length,denied:burst.filter(x=>x[0]===429).length,final:read?reads:writes,remaining:[...new Set(burst.map(x=>x[1]))],throttled:commits.slice(n).filter(x=>x.p_throttled).length}
 }
 await fill('loss')
 fail=true;downstream=true
 const failed=await send('/progress/level/12')
 await until(()=>calls.length===100)
 assert.equal(failed[0],500);assert.equal(calls.at(-1).p_status,500)
 fail=false;downstream=false
 results.loss={failed,next:await send()}
 await until(()=>calls.length===101)
 await fill('rollback')
 const last=await send()
 await until(()=>commits.length===100)
 missing=true
 results.rollback={last,next:await send()}
 await until(()=>calls.length===101)
 await fill('disconnect')
 block=Promise.withResolvers();start=Promise.withResolvers()
 const ac=new AbortController()
 const attempt=send('/progress/level/12',ac.signal).then(()=>false,()=>true)
 await until(()=>auth>0 && !!start)
 await Promise.race([start.promise,attempt.then(()=>{throw Error('early finish')})])
 ac.abort();assert.equal(await attempt,true);await delay(250);block.resolve()
 await delay(600)
 results.disconnect={committed:commits.length-99,next:await send()}
 await until(()=>commits.length>=100)
 fresh('latency')
 for(const missingV2 of [false,true]){
   missing=missingV2
   const times=[]
   const before=auth
   for(let i=0;i<220;i++){
     const t=performance.now()
     const [status]=await send('/token')
     assert.equal(status,200)
     if(i>=20)times.push(performance.now()-t)
   }
   times.sort((a,b)=>a-b)
   results[missing?'fallback':'normal']={p50:times[99],p95:times[189],authCalls:auth-before}
 }
 await until(()=>commits.length===440)
 assert.deepEqual(bad,[])
 console.log(JSON.stringify(results))
}finally{await harness.close();globalThis.fetch=original}
