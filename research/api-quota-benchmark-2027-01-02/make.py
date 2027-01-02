from pathlib import Path
for d in ('main','draft','pg'):
 p=Path(d+'/scripts')
 s=(p/'cost-replay.ts').read_text()
 s=s[:s.index('  const request = async')]
 s=s.replace('length: 12','length: 200').replace('cost-replay-worker.ts','lab-worker.ts').replace("API_HOST:","FULL:process.env.ARM==='full'?'yes':'no', API_HOST:").replace('    durable_objects:',"""    ratelimits:[{name:'API_ABUSE_LIMITER',namespace_id:'1001',simple:{limit:300,period:60}}],
    durable_objects:""")
 s=s[:s.index("        case '/rest/v1/rpc/authenticate")] + """        case '/rest/v1/rpc/reserve':
        case '/rest/v1/rpc/authenticate_api_token':
        case '/rest/v1/rpc/record_api_gateway_accounting':
        case '/rest/v1/rpc/record_api_request_activity':
          return bridge(url.pathname.split('/').at(-1),await body())
        case '/rest/v1/rpc/merge_progress_data': return reply(1,injectedFailure?500:200);
""" + s[s.index("        case '/rest/v1/rpc/get_progress_task_id_aliases"):]
 s=s.replace("args.p_user_id === 'fixture-' + id","args.p_user_id.replaceAll('-','')===createHash('md5').update('user'+id).digest('hex')")
 (p/'lab.ts').write_text(s+Path('tail.ts').read_text())
 w=p/'fixtures/cost-replay-worker.ts'
 (w.parent/'lab-worker.ts').write_text(w.read_text().replace('pending.push(promise)','ctx.waitUntil(promise)').replace('await Promise.allSettled(pending);','').replace('doRequests++;',"""doRequests++;
            if(request.headers.has('lab-fail-do')) throw Error('synthetic outage');"""))
