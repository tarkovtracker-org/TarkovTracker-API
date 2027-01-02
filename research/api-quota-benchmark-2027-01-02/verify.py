from pathlib import Path
import json,collections,statistics
def read(name):return json.loads(Path('results/'+name+'.json').read_text())
for arm in ['main','draft','lean','full']:
 pg=arm in ('lean','full')
 for round in range(1,5):
  x=read(arm+'-'+str(round))
  assert x['arm']==arm
  assert x['healthy']=='2110|327|225|2662|2662|'+('2437' if pg else '')
  assert sum(p['n'] for p in x['phases'][:9])==1223
  assert all(len(p['rows'])==p['n'] for p in x['phases'])
  assert all(min(p['cpuMs'])>=0 for p in x['phases'])
  assert all(sum(p['cpuMs'][i] for p in x['phases'])>0 for i in range(4))
  for p in x['phases']:
   n=p['n'] if p['name']!='anonymous' else 0
   assert p['counts']==({('reserve' if pg else 'authenticate_api_token'):n,('record_api_request_activity' if arm=='full' else 'record_api_gateway_accounting'):n} if n else {})
   for r in p['rows']:
    if r['status']==401:continue
    assert int(r['reset'])%86400==0
    assert 0<=int(r['left'])<int(r['limit'])
  print(arm,round,'timing, CPU, SQL, headers OK')
 q=read(arm+'-proof')['proof']
 for name,cap in [('token',1000),('bad',100)]:
  a=q[name]
  assert collections.Counter(r['status'] for r in a['burst'])=={200 if name=='token' else 400:1,429:15}
  assert a['held'][5]==(cap if pg else 0)
  assert a['held'][3]==(cap+15 if arm=='full' else cap-1)
  assert a['after'][3:5]==[cap+15,cap+15]
 assert q['ip']['allowed']==300 and q['ip']['last']['retry']=='60'
 assert q['before']['state']==[0]*6
 assert q['after']['state']==({'full':[0,1,0,1,0,1],'lean':[0,0,0,0,0,1]}.get(arm,[0]*6))
 assert q['loss']['state']==[0,100 if arm=='full' else 99,1,101 if arm=='full' else 100,100,100 if pg else 0]
 if not pg:
  assert q['outage']['state'][1]==101
  assert '1 passed' in Path('results/'+arm+'-utc.txt').read_text()
 if arm=='main': continue
 team=read(arm+'-team')['proof']['team']
 assert team['no']['status']==403 and team['token']['left']=='998'
 for j in [1,2]:
  w=read(arm+'-wire'+str(j))
  assert w['reports']==w['auth']==677 and w['posts']==102
  assert w['state']=='102|31|133|'+('102' if pg else '')
  assert sum(r[1]==200 for r in w['burst'])==1
 for pause in ['off','on']:
  w=read(arm+'-'+pause)
  assert w['reports']==w['auth']==720 and w['posts']==528
  if pause=='on':
   assert sum(int(line.split('|')[0]) for line in Path('results/'+arm+'-on.txt').read_text().splitlines())==(1440 if pg else 720)
assert 'PASS' in Path('results/sql.txt').read_text()
for arm in ["draft","lean","full"]:
 q=read(arm+"-fault")["proof"]
 assert q["rejected"]["merge"]==(arm!="full")
 assert q["recovery"]["row"]["left"]==("99" if arm=="full" else "98")
print('All proof, socket, pressure, tier and rollover assertions passed')
