from pathlib import Path
import json
for g in ['*-wire*.json','*-off.json','*-on.json']:
 for f in Path('results').glob(g):
  lines=f.read_text().splitlines()
  if len(lines)<2: continue
  records=[a for a in lines if a.startswith('{"arm":')]
  if len(records)!=1:continue
  assert json.loads(records[0])['arm'] in ['lean','draft','full']
  f.write_text(records[0]+'\n')
