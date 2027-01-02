import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {request} from 'node:http'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
const req=createRequire(import.meta.resolve('wrangler'))
const {Miniflare,convertV4MiniflareOptions}=req('miniflare')
const {build}=req('esbuild')
const script=(await build({entryPoints:['./src/index.ts'],format:'esm',bundle:true,write:false,external:['cloudflare:workers']})).outputFiles[0].text
const docker=(...a)=>execFileSync('docker',a,{encoding:'utf8'}).trim()
const ip=docker('inspect','-f','{{.NetworkSettings.Networks.q96lab.IPAddress}}','q96rest')
assert(/^172\.\d+\.\d+\.\d+$/.test(ip))
const arm=process.env.ARM,pg=arm!=='draft'
let rtt=0,posts=0,reports=0,auth=0,hold=false
const gate=Promise.withResolvers(),started=Promise.withResolvers()
const errors=[]
function runtime(){
 return new Miniflare(convertV4MiniflareOptions({cf:false,host:'127.0.0.1',workers:[{name:'test',script,modules:true,compatibilityDate:'2026-08-25',bindings:{FULL:arm==='full'?'yes':'no',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock',DAILY_READ_LEASE_MODE:'off'},durableObjects:{API_GATEWAY_LIMITER:{className:'ApiGatewayRateLimiter',useSQLite:true}},outboundService:async input=>{
 const rpc=new URL(input.url).pathname.split('/').at(-1)
 if(rpc==='merge_progress_data'){posts++;if(hold){started.resolve();await gate.promise};return new Response('1')}
 if(!['authenticate_api_token','reserve','record_api_gateway_accounting','record_api_request_activity'].includes(rpc))throw Error(rpc)
 const body=await input.text()
 if(rtt)await delay(rtt)
 const resp=await fetch('http://'+ip+':3000/rpc/'+rpc,{method:'POST',headers:{'Content-Type':'application/json'},body,redirect:'error'})
 const data=await resp.text()
 if(!resp.ok)errors.push([rpc,resp.status,data])
 if(rpc.startsWith('record'))reports++;else auth++
 return new Response(data||null,{status:resp.status,headers:{'Content-Type':'application/json'}})
}}]}))
}
const runtimes=[runtime()],results=[]
const headers=id=>({Authorization:'Bearer '+['PVP','PVE','SZN'][id%3]+'_synthetic_'+id,'User-Agent':'WireTest/1.0'})
const drain=async()=>{
 for(let i=0;i<500&&auth!==reports;i++)await delay(10)
 assert.equal(auth,reports);assert.deepEqual(errors,[])
}
try{
 const base=await runtimes[0].ready
 assert.equal(base.hostname,'127.0.0.1')
 const send=async(id,write=false,url=base)=>{
  const t=performance.now()
  const res=await fetch(new URL(write?'/progress/level/12':'/token',url),{method:write?'POST':'GET',headers:headers(id)})
  const data=await res.json()
  if(!write){assert.equal(data.gameMode,['pvp','pve','seasonal'][id%3]);assert(Number.isInteger(data.calls))}
  assert([200,429].includes(res.status),JSON.stringify([data,errors]))
  assert(res.headers.has('X-RateLimit-Remaining'))
  return [performance.now()-t,res.status,+res.headers.get('X-RateLimit-Remaining')]
 }
 for(let i=0;i<16;i++)await send(60+i%12)
 await drain()
 for(const lag of [0,20,80])for(const c of [1,8]){
   rtt=lag
   const rows=[],n=c===1?48:128
   for(let i=0;i<n;i+=c)rows.push(...await Promise.all(Array.from({length:c},(_,j)=>send(60+(i+j)%12))))
   await drain();assert(rows.every(r=>r[1]===200))
   results.push({lag,c,rows})
 }
 rtt=0
 if(pg)runtimes.push(runtime())
 const second=await runtimes.at(-1).ready
 assert.equal(second.hostname,'127.0.0.1')
 for(let i=0;i<99;i++)assert.equal((await send(72,true))[2],99-i)
 await drain()
 const burst=await Promise.all(Array.from({length:32},(_,i)=>send(i%2?72:172,true,i%2?base:second)))
 await drain();assert.equal(posts,100);assert.equal(burst.filter(r=>r[1]===429).length,31)
 hold=true
 const client=request(new URL('/progress/level/12',base),{method:'POST',headers:headers(75)})
 client.on('error',()=>{});client.end()
 await Promise.race([started.promise,delay(4000,null,{ref:false}).then(()=>{throw Error('no start')})])
 client.destroy();await delay(150);gate.resolve();await delay(500);await drain()
 const last=await send(75,true);await drain();assert.equal(last[2],98)
 const state=docker('exec','q96db','psql','-h','/tmp','-Atc',`select sum(writes),sum(throttled),(select count(*) from private.api_request_activity where kind='write'),(select sum(used) from quota_lab.daily_usage where kind='write') from api_usage_daily where token_id not like 'token-%'`)
 assert.equal(state,'102|31|133|'+(pg?'102':''))
 console.log(JSON.stringify({arm,results,burst,posts,reports,auth,state,last}))
} finally {gate.resolve();await Promise.all(runtimes.map(m=>m.dispose()))}
