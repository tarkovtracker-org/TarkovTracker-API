import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {request} from 'node:http'
const req=createRequire(import.meta.resolve('wrangler'))
const {Miniflare,convertV4MiniflareOptions}=req('miniflare')
const {build}=req('esbuild')
const script=(await build({entryPoints:['./src/index.ts'],format:'esm',bundle:true,write:false,external:['cloudflare:workers']})).outputFiles[0].text
const gate=Promise.withResolvers(), started=Promise.withResolvers()
let n=0
const mf=new Miniflare(convertV4MiniflareOptions({cf:false,host:'127.0.0.1',workers:[{name:'test',script,modules:true,compatibilityDate:'2026-08-25',bindings:{SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock',DAILY_READ_LEASE_MODE:'off'},durableObjects:{API_GATEWAY_LIMITER:{className:'ApiGatewayRateLimiter',useSQLite:true}},outboundService:async input=>{
 const rpc=new URL(input.url).pathname.split('/').at(-1)
 if(rpc.startsWith('authenticate_api_token'))return Response.json({token_id:'a',user_id:'a',permissions:['WP'],game_mode:'pvp',note:null,is_active:true,usage_count:0,last_used_at:null,created_at:null,expires_at:null,tier:'free',...rpc.endsWith('v2')&&{daily_reads:0,daily_writes:n,usage_day:new Date().toISOString().slice(0,10)}})
 if(rpc==='merge_progress_data'){started.resolve();await gate.promise;return new Response('1')}
 if(rpc==='record_api_gateway_accounting'){console.log('accounted',await input.text());n++;return new Response(null,{status:204})}
 throw Error(rpc)
}}]}))
try {
 const url=await mf.ready
 if(url.hostname!=='127.0.0.1')throw Error('nonlocal')
 const client=request(new URL('/progress/level/12',url),{method:'POST',headers:{Authorization:'Bearer PVP_fixture','User-Agent':'synthetic/1.0'}})
 client.on('error',e=>console.log('disconnect',e.code))
 client.on('response',r=>console.log('response',r.statusCode))
 client.end()
 await Promise.race([started.promise,delay(4000,null,{ref:false}).then(()=>{throw Error('no start')})])
 client.destroy()
 await delay(500)
 gate.resolve()
 await delay(1000)
 console.log('accounting calls',n)
} finally {await mf.dispose()}
