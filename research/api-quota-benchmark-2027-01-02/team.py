from pathlib import Path
for d in ['draft','pg']:
 p=Path(d+'/scripts/lab.ts')
 s=p.read_text().replace("case '/rest/v1/rpc/merge_progress_data'", """case '/rest/v1/rpc/read_api_team_progress':return reply({revision:'b'.repeat(32),members:[{user_id:(await body()).p_user_id,game_edition:1,progress_data:null}]})
        case '/rest/v1/rpc/merge_progress_data'""").replace("const path=write?", "const path=route==='team'?'/team/progress':write?")
 s=s[:s.index('      for(const [id,read]')] + """      await harness.listen();globalThis.fetch=mock;counts={};group++
      const no=await send(58,'team',403)
      assert.equal(no.left,null);await drain(0)
      const yes=await send(57,'team'),token=await send(57,'token')
      await drain(2)
      assert.equal(yes.left,'999');assert.equal(token.left,'998')
      assert.deepEqual(state(57),[2,0,0,2,2,pg?2:0])
      proof.team={no,yes,token,counts}
    }
""" + s[s.index('    if(!process.env.PROOF){'):]
 (p.parent/'team.ts').write_text(s)
