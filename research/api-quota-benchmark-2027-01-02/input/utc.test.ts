import { it, expect, vi } from 'vitest';
import worker, { ApiGatewayRateLimiter } from '../index';
import {authResult} from './auth-fixture'
it('assigns quota by admission day even when reporting is delayed', async()=>{
  const midnight=Date.parse("2027-01-02T00:00:00Z")
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(midnight-1000)
  const state={storage:{get:async()=>({count:99,windowSec:86400,anchor:'utc-day',resetAt:midnight}),put:async()=>{},getAlarm:async()=>null,setAlarm:async()=>{}}}
  const limiter=new ApiGatewayRateLimiter(state as any,{} as any)
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'mock', API_GATEWAY_LIMITER:{idFromName:(k:string)=>k,get:()=>({fetch:(url:string,init:any)=>limiter.fetch(new Request(url,init))})}} as any
  let nextDay=0
  let resolve!:()=>void
  const held=new Promise<void>(r=>resolve=r)
  vi.stubGlobal('fetch',async (url:string,init:any)=>{
    const v2=url.endsWith('authenticate_api_token_v2')
    if(v2||url.endsWith('authenticate_api_token')) return Response.json({...authResult,permissions:['WP'],...v2&&{daily_writes:Date.now()<midnight?99:nextDay,daily_reads:0,usage_day:new Date().toISOString().slice(0,10)}})
    if(!url.endsWith('record_api_gateway_accounting'))throw Error(url)
    await held
    if(Date.now()>=midnight)nextDay+=JSON.parse(init.body).p_writes
    return new Response(null,{status:204})
  })
  const pending:Promise<unknown>[]=[]
  const request=()=>worker.fetch(new Request('https://localhost/progress/level/0',{method:'POST',headers:{Authorization:'Bearer PVP_fixture','User-Agent':'Test/1.0'}}),env,{waitUntil:(p:Promise<unknown>)=>pending.push(p)} as any)
  try {
    const before=await request()
    expect(before.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(before.headers.get('X-RateLimit-Reset')).toBe(String(midnight/1000))
    vi.setSystemTime(midnight+1000)
    resolve();await Promise.all(pending)
    expect(nextDay).toBe(1)
    const after=await request()
    expect(after.headers.get('X-RateLimit-Reset')).toBe(String(midnight/1000+86400))
    expect(after.headers.get('X-RateLimit-Remaining')).toBe('99')
  } finally {resolve();await Promise.all(pending);vi.useRealTimers();vi.unstubAllGlobals()}
})
