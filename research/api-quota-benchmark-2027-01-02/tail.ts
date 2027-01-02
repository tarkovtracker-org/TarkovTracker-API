  const arm=process.env.ARM, pg=['full','lean'].includes(arm), full=arm==='full'
  const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim()
  const sql=(q)=>docker('exec','q96db','psql','-qXAt','-h','/tmp','-v','ON_ERROR_STOP=1','postgres','-c',q)
  const ip=docker('inspect','-f','{{.NetworkSettings.Networks.q96lab.IPAddress}}','q96rest')
  assert(/^172\.\d+\.\d+\.\d+$/.test(ip))
  const cpuFiles=['q96db','q96rest'].map(c=>'/sys/fs/cgroup/system.slice/docker-'+docker('inspect','-f','{{.Id}}',c)+'.scope/cpu.stat')
  let phaseLabel='boot'
  const pending=new Set(), errors=[], phases=[]
  let counts={}, loss=false,hold=null, authFail='',group=0
  const bridge=async (rpc,args)=>{
    counts[rpc]=(counts[rpc]||0)+1
    const bg=rpc.startsWith('record')
    if(!bg&&authFail==='before')return Response.json({}, {status:503})
    const promise=(async()=>{
      if(bg&&hold)await hold.promise
      if(bg&&loss)return Response.json({}, {status:500})
      const res=await originalFetch('http://'+ip+':3000/rpc/'+rpc,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args),redirect:'error'})
      const data=await res.text()
      if(!res.ok)errors.push([rpc,res.status,data])
      if(!bg&&authFail==='after')return Response.json({}, {status:503})
      return new Response(data||null,{status:res.status,headers:{'Content-Type':'application/json'}})
    })()
    pending.add(promise)
    try{return await promise}finally{pending.delete(promise)}
  }
  const drain=async(n=0)=>{
    for(let i=0;i<500 && (counts.record_api_gateway_accounting||counts.record_api_request_activity||0)<n;i++)await new Promise(r=>setTimeout(r,5))
    await Promise.all([...pending])
    assert.deepEqual(errors,[]);assert.equal(unhandled.size,0,[...unhandled].join())
    assert.equal(counts.record_api_gateway_accounting||counts.record_api_request_activity||0,n,JSON.stringify(counts))
  }
  const send=async(id,route='token',expected=200,extra={})=>{
    const headers:any={'User-Agent':'CostReplay/1.0','CF-Connecting-IP':'192.0.2.'+group,...extra}
    if(id>=0)headers.Authorization='Bearer '+accounts[id].token
    if(route==='304')headers['If-None-Match']=etags.get(id)
    const write=['write','bad'].includes(route)
    const path=write?'/progress/level/'+(route==='bad'?0:12):route==='token'?'/token':['/progress','/api/v2/progress','/v2/progress','/api/progress'][(id+4)%4]
    const start=performance.now()
    const res=await harness.getWorker().fetch(host+path,{method:write?'POST':'GET',headers})
    const bytes=(await res.arrayBuffer()).byteLength
    const ms=performance.now()-start
    const h=(k)=>res.headers.get(k)
    if(expected)assert.equal(res.status,expected,JSON.stringify([route,id,res.status,errors,[...unhandled],harness.getLogs().slice(-2)]))
    if(['progress','304'].includes(route)&&[200,304].includes(res.status)){
      assert.match(h('cache-control'),/private/);assert(h('etag'))
      if(route==='304')assert.equal(h('etag'),etags.get(id))
      etags.set(id,h('etag'))
    }
    assert(h('replay-do-requests')!==null)
    return {ms,status:res.status,bytes,do:+h('replay-do-requests'),doMs:+h('replay-do-wall-ms'),left:h('X-RateLimit-Remaining'),limit:h('X-RateLimit-Limit'),reset:h('X-RateLimit-Reset'),retry:h('Retry-After')}
  }
  try{
    async function checks(){
      const state=(i)=>sql(`with u as (select md5('user${i}')::uuid id)
       select coalesce(sum(reads),0),coalesce(sum(writes),0),coalesce(sum(throttled),0),
       (select coalesce(sum(usage_count),0) from api_tokens,u where user_id=id),
       (select count(*) from private.api_request_activity x,u where x.user_id=u.id),
       (select coalesce(sum(used),0) from quota_lab.daily_usage,u where user_id=id)
       from api_usage_daily,u where user_id=id`).split('|').map(Number)
      for(const [id,read] of [[50,true],[51,false]]){
        const cap=read?1000:100,route=read?'token':'bad',ok=read?200:400
        const fill=await phase('prefill'+id,cap-1,16,i=>send(id+i%2*100,route,ok))
        assert.equal(new Set(fill.map(r=>r.left)).size,cap-1)
        assert(fill.every(r=>+r.left>=1&&+r.left<cap&&+r.limit===cap))
        hold=Promise.withResolvers();counts={};group++
        const burst=await Promise.all(Array.from({length:16},(_,i)=>send(id+i%2*100,route,0)))
        const held=state(id)
        hold.resolve();hold=null;await drain(16)
        assert.equal(burst.filter(r=>r.status===ok).length,1)
        assert.equal(burst.filter(r=>r.status===429&&r.retry).length,15)
        assert(burst.every(r=>r.left==='0'&&r.reset===fill[0].reset))
        const after=state(id)
        assert.deepEqual(after,[read?cap:0,read?0:cap,15,cap+15,cap+15,pg?cap:0])
        proof[route]={held,after,burst}
      }
      await phase('lossfill',99,16,()=>send(52,'bad',400))
      loss=true;injectedFailure=true
      const [failed]=await phase('failed',1,1,()=>send(52,'write',500))
      loss=false;injectedFailure=false
      const [next]=await phase('following',1,1,()=>send(52,'write',429))
      proof.loss={failed,next,state:state(52)}
      assert.deepEqual(proof.loss.state,[0,full?100:99,1,full?101:100,100,pg?100:0])
      counts={};group++
      for(const [id,status] of [[90,401],[91,401],[92,403],[93,401]]){
        const row=await send(id,'bad',status);assert(!row.left&&!row.do)
        assert.deepEqual(state(id),[0,0,0,0,0,0])
      }
      await drain(0)
      proof.invalid=counts
      counts={}
      await send(53,'token',400,{'User-Agent':'abc'})
      await send(53,'token',400,{'User-Agent':'x'.repeat(201)})
      assert.deepEqual(counts,{})
      const [paid]=await phase('paid',1,1,()=>send(94,'bad',400))
      assert.equal(paid.left,'599')
      proof.paid=paid
      for(const fault of ['before','after']){
        counts={};authFail=fault
        const row=await send(54,'write',500);authFail=''
        await drain(0)
        proof[fault]={row,state:state(54)}
      }
      const [retry]=await phase('retry',1,1,()=>send(54,'write'))
      proof.retry={retry,state:state(54)}
      assert.equal(retry.left,pg?'98':'99')
      if(!pg){
        await phase('outagefill',99,16,()=>send(55,'bad',400))
        const [open]=await phase('outage',1,1,()=>send(55,'write',200,{'lab-fail-do':'1'}),1)
        const [last]=await phase('recovered',1,1,()=>send(55,'write'))
        proof.outage={open,last,state:state(55)}
        assert.equal(open.left,null);assert.equal(last.left,'0')
      }
      counts={};group++
      const headers={'CF-Connecting-IP':'198.51.100.17'}
      const untilNext=60000-Date.now()%60000
      if(untilNext<20000)await new Promise(resolve=>setTimeout(resolve,untilNext+100))
      const ipStart=Date.now()
      const ip=[]
      for(let i=0;i<301;i++)ip.push(await send(56,'token',0,headers))
      const allowed=ip.filter(r=>r.status===200).length
      await drain(allowed)
      assert.equal(Math.floor(ipStart/60000),Math.floor(Date.now()/60000));proof.ip={ipStart,ipEnd:Date.now(),allowed,last:ip.at(-1),counts,state:state(56)}
      assert.equal(allowed,300);assert.equal(ip.at(-1).status,429);assert.equal(ip.at(-1).left,null)
      assert.equal(counts[pg?'reserve':'authenticate_api_token'],300)
      const [other]=await phase('otherIP',1,1,()=>send(56));assert.equal(other.left,'699')
    }
    await harness.listen();globalThis.fetch=mock
    const cpu=workerdCpuReader()
    const times=()=>[cpu(),...cpuFiles.map(f=>+readFileSync(f,'utf8').match(/usage_usec (\d+)/)[1]/1000),Object.values(process.cpuUsage()).reduce((a,b)=>a+b)/1000]
    const phase=async(name,n,c,gen,bg=n)=>{
      counts={};upstream={};group++
      if(!process.env.PROOF)phaseLabel=name
      const rows=[],startCpu=times(),start=performance.now()
      for(let i=0;i<n;i+=c){
        if(i&&i%192===0)group++
        rows.push(...await Promise.all(Array.from({length:Math.min(c,n-i)},(_,j)=>gen(i+j))))
      }
      const elapsed=performance.now()-start
      await drain(bg)
      const drained=performance.now()-start
      const cpuMs=times().map((x,i)=>x-startCpu[i])
      if(bg===n&&name!=='outage')for(const row of rows){
        assert(row.left!==null&&row.reset&&row.limit,name)
        if(row.status===429)assert(+row.retry>0&&row.left==='0')
      }
      assert(rows.every(r=>r.do<=(pg?0:1)))
      phases.push({name,n,c,elapsed,drained,cpuMs,counts,upstream,rows})
      return rows
    }
    if(!process.env.PROOF){
    const {spawn}=await import('node:child_process')
    const sampler=spawn('docker',['exec','-i','q96db','psql','-XqAt','-h','/tmp','postgres'])
    let samples='',sampleName='boot'
    sampler.stdout.on('data',data=>samples+=data)
    sampler.stderr.pipe(process.stderr)
    const ended=new Promise(resolve=>sampler.once('close',resolve))
    const timer=setInterval(()=>sampler.stdin.write(`select '${phaseLabel}', count(*), count(*) filter(where wait_event_type='Lock'),count(*) filter(where wait_event='transactionid'),count(*) filter(where wait_event='tuple'),count(*) filter(where wait_event='WALSync') from pg_stat_activity where state='active' and query like 'WITH pgrst_source%';\n`),20)
    try{
    await phase('cold',12,8,i=>send(i,'progress'))
    await phase('hot-full',96,8,i=>send(i%12,'progress'))
    await phase('hot-conditional',96,8,i=>send(i%12,'304',304))
    injectedFailure=true
    await phase('upstream-error',1,1,()=>send(0,'304',500))
    injectedFailure=false
    await phase('client-retry',1,1,()=>send(0,'304',304))
    await phase('anonymous',1,1,()=>send(-1,'progress',401),0)
    await phase('hot-key-fill',983,8,()=>send(11,'304',304))
    await phase('first-quota-denial',1,1,()=>send(11,'304',429))
    await phase('cached-quota-denial',32,8,()=>send(11,'304',429))
    for(const c of [1,8,32])await phase('mixed'+c,384,c,i=>send(12+i%24,i%5===0?'write':i%2?'progress':'token'))
    await phase('hot-writes',96,32,i=>send(i%2?140:40,'write'))
    await phase('denied',192,32,()=>send(11,'304',429))
    }finally{clearInterval(timer);sampler.stdin.end();assert.equal(await ended,0)}
    const stats=JSON.parse(sql(`select json_agg(s) from (select case when query like '%"reserve"%' then 'reserve' when query like '%"authenticate_api_token"%' then 'auth' else 'report' end rpc,calls,total_exec_time,max_exec_time,shared_blks_hit,shared_blks_read,shared_blks_dirtied,shared_blks_written,wal_bytes,wal_records from pg_stat_statements where toplevel and query ilike '%pgrst_source%' and query ilike 'WITH%')s`))
    const totals=()=>sql(`select sum(reads),sum(writes),sum(throttled),(select sum(usage_count) from api_tokens),(select count(*) from private.api_request_activity),(select sum(used) from quota_lab.daily_usage) from api_usage_daily where token_id not like 'token-%'`)
    const healthy=totals()
    const detail=JSON.parse(sql(`select json_agg(s) from (select left(query,38) op,calls,rows,total_exec_time,max_exec_time,wal_bytes from pg_stat_statements where not toplevel and (query like 'INSERT INTO%' or query like 'UPDATE public.api_tokens%'))s`))
    assert.equal(healthy,'2110|327|225|2662|2662|'+(pg?'2437':''))
    console.log(JSON.stringify({arm,phases,stats,healthy,detail,samples}))
    }else{await checks();console.log(JSON.stringify({arm,proof}))}
  } finally {globalThis.fetch=originalFetch;await harness.close()}
}
const proof={}
await replay(process.cwd(),false)
