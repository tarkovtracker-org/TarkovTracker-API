from pathlib import Path
s=Path('wire.mjs').read_text().replace("'Content-Type':'application/json'","'Content-Type':'application/json','x-lab-pressure':process.env.PAUSE")
s=s[:s.index(' for(let i=0;i<16;i++)')] + """
 for(let j=0;j<2;j++){await Promise.all(Array.from({length:32},(_,i)=>send(i)));await drain()}
 for(const type of ['distributed','hot','denied']){
  for(let iteration=0;iteration<4;iteration++){
   const id=60+iteration*3
   if(type==='denied'){
    for(let i=0;i<4;i++)await send(id,true)
    await drain()
   }
   const t=performance.now()
   const rows=await Promise.all(Array.from({length:32},(_,i)=>send(type==='distributed'?i:id,true)))
   const returned=performance.now()-t
   await drain()
   assert(rows.every(r=>r[1]===(type==='denied'?429:200)))
   results.push({type,iteration,rows,returned,drained:performance.now()-t})
   if(type==='hot'){
    for(let i=0;i<2;i++){await Promise.all(Array.from({length:32},()=>send(id,true)));await drain()}
   }
  }
 }
 assert.equal(posts,528)
 console.log(JSON.stringify({arm,results,auth,reports,posts}))
""" + s[s.index('} finally {gate.resolve()'):]
Path('pressure.mjs').write_text(s)
