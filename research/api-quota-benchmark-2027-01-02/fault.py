from pathlib import Path
for d in ['draft','pg']:
 p=Path(d+'/scripts/lab.ts')
 s=p.read_text()
 s=s[:s.index('      for(const [id,read]')] + """      await harness.listen();globalThis.fetch=mock;counts={};group++
      sql(\x60create function quota_lab.broken() returns trigger language plpgsql as $$begin raise exception 'lab abort';end;$$;
       create trigger failed_usage before insert on public.api_usage_daily for each row execute function quota_lab.broken()\x60)
      try{
       const r=await send(60,'write',full?500:200)
       for(let i=0;i<300&&!errors.length;i++)await new Promise(resolve=>setTimeout(resolve,5))
       assert.equal(errors.length,1);assert.equal(JSON.parse(errors[0][2]).message,'lab abort')
       proof.rejected={row:r,state:state(60),rpc:errors.pop()[0],counts,merge:Object.keys(upstream).some(k=>k.endsWith('merge_progress_data'))}
       assert.equal(proof.rejected.merge,!full)
       assert.deepEqual(proof.rejected.state,[0,0,0,0,0,arm==='lean'?1:0])
      }finally{sql('drop trigger failed_usage on public.api_usage_daily;drop function quota_lab.broken()')}
      counts={}
      const retry=await send(60,'write');await drain(1)
      proof.recovery={row:retry,state:state(60)}
      assert.equal(retry.left,full?'99':'98')
      assert.deepEqual(proof.recovery.state,[0,1,0,1,1,pg?(full?1:2):0])
    }
""" + s[s.index('    if(!process.env.PROOF){'):]
 (p.parent/'fault.ts').write_text(s)
