import math,statistics as st,json,csv,pathlib
from pathlib import Path
def pct(v,p):
 return round(sorted(v)[math.ceil(len(v)*p/100)-1],3)
def dist(v):
 return [len(v),*[pct(v,p) for p in (50,95,99)]]
def writer(name,cols,rows):
 with open(name+'.csv','w') as f:
  w=csv.writer(f);w.writerow(cols.split());w.writerows(rows)
def load(file):
 return json.loads(Path('results/'+file+'.json').read_text())
phases=[];runs=[];wire=[];counter=[]
for arm in ['main','draft','lean','full']:
 files=[load(arm+'-'+str(i)) for i in range(1,5) if Path('results/'+arm+'-'+str(i)+'.json').exists()]
 if not files:continue
 names=[p['name'] for p in files[0]['phases']]
 for idx,x in enumerate(files):
  r=x['phases']
  do=sum(row['do'] for a in r for row in a['rows'])
  assert do==dict(main=2438,draft=2437,lean=0,full=0)[arm]
  assert sum(a['n'] for a in r)==2663
  assert sum(row['do'] for a in r[:9] for row in a['rows'])==dict(main=1190,draft=1189,lean=0,full=0)[arm]
  assert all(row['do']==(0 if arm in ['lean','full'] or row['status']==401 or row['status']==429 and not (arm=='main' and p['name']=='first-quota-denial') else 1) for p in r for row in p['rows'])
  db=x['stats']
  assert len(db)==2 and all(a['calls']==2662 for a in db)
  writes=sum(a['rows'] for a in x['detail'])
  assert writes==7986+(2437 if arm in ['lean','full'] else 0)
  runs.append([arm,idx+1,do,*[round(sum(a['cpuMs'][i] for a in r)) for i in range(4)],round(sum(a['elapsed'] for a in r)),round(sum(a['drained'] for a in r)),writes,*[round(sum(a[k] for a in db)) for k in ['wal_bytes','shared_blks_hit','shared_blks_read','shared_blks_dirtied','shared_blks_written']],*[round(a['total_exec_time']/a['calls'],3) for a in sorted(db,key=lambda a:a['rpc']=='report')]])
  for a in x['detail']:counter.append([arm,idx+1,a['op'].splitlines()[0],a['calls'],a['rows'],round(a['total_exec_time'],2),round(a['max_exec_time'],2),a['wal_bytes']])
 for name in names+['all','replay','mixed']:
  select=names if name=='all' else names[:9] if name=='replay' else names[9:12] if name=='mixed' else [name]
  by=[[p for p in x['phases'] if p['name'] in select] for x in files]
  rows=[r for group in by for p in group for r in p['rows']]
  times=[r['ms'] for r in rows]
  samples=[list(map(int,line.split('|')[1:])) for x in files for line in x['samples'].splitlines() if line.split('|')[0] in select]
  locks=sum(s[1] for s in samples);active=sum(s[0] for s in samples)
  wins=[pct([r['ms'] for p in group for r in p['rows']],95) for group in by]
  phases.append([arm,name,*dist(times),min(wins),max(wins),round(sum(r['do'] for r in rows)/len(files)),*[round(sum(p['cpuMs'][i] for group in by for p in group)/len(times),3) for i in range(4)],active,locks,max([s[1] for s in samples] or [0]),sum(s[2] for s in samples),sum(s[3] for s in samples),round(1000*len(rows)/sum(p['drained'] for group in by for p in group),2)])
 ws=[load(arm+'-wire'+str(i)) for i in [1,2] if Path('results/'+arm+'-wire'+str(i)+'.json').exists() and Path('results/'+arm+'-wire'+str(i)+'.json').stat().st_size]
 if ws:
  for g in ws[0]['results']:
   wire.append([arm,g['lag'],g['c'],*dist([r[0] for x in ws for a in x['results'] if (a['lag'],a['c'])==(g['lag'],g['c']) for r in a['rows']])])
writer('phases','arm phase n p50 p95 p99 minRunP95 maxRunP95 DO_per_run workerdCPU_ms_req dbCPU_ms_req restCPU_ms_req nodeCPU_ms_req activeSamples lockSamples peakLocks xidSamples tupleSamples drainedRPS',phases)
writer('runs','arm run DO workerdCPU dbCPU restCPU nodeCPU elapsed_ms drained_ms rows WAL_bytes hits reads dirtied written pre_ms report_ms',runs)
writer('writes','arm run SQL calls rows total_ms max_ms wal_bytes',counter)
writer('wire','arm extra_ms concurrency n p50 p95 p99',wire)
pressure=[]
for arm in ['draft','lean','full']:
 for pause in ['off','on']:
  f=Path('results/'+arm+'-'+pause+'.json')
  if not f.exists() or not f.stat().st_size: continue
  for name in ['distributed','hot','denied']:
   xs=[r for r in json.loads(f.read_text())['results'] if r['type']==name]
   pressure.append([arm,pause,name,*dist([t[0] for a in xs for t in a['rows']]),round(st.mean(a['returned'] for a in xs),1),round(st.mean(a['drained'] for a in xs),1)])
writer('pressure','arm pause scenario n p50 p95 p99 meanLastResponse meanDrained',pressure)
pairs=[]
for arm in ['draft','full']:
 for i in range(1,7):
  try:x=load(('pairs/' if i>4 else '')+arm+'-'+str(i))
  except FileNotFoundError:continue
  assert x['healthy']=='2110|327|225|2662|2662|'+('2437' if arm=='full' else '')
  assert len(x['stats'])==2 and all(a['calls']==2662 for a in x['stats'])
  for name in ['all','mixed8','denied','hot-key-fill','hot-writes']:
   p=[a for a in x['phases'] if name=='all' or a['name']==name]
   pairs.append([arm,i,name,*dist([r['ms'] for a in p for r in a['rows']]),round(sum(a['drained'] for a in p)),*[round(sum(a['cpuMs'][j] for a in p)) for j in range(3)],sum(r['do'] for a in p for r in a['rows']),*[round(a['total_exec_time']/a['calls'],3) for a in sorted(x['stats'],key=lambda a:a['rpc']=='report')]])
writer('paired','arm run phase n p50 p95 p99 drained_ms workerdCPU dbCPU restCPU DO run_pre_ms run_report_ms',pairs)
