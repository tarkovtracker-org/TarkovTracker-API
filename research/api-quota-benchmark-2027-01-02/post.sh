set -eu
export CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
for d in main draft; do
 cp input/utc.test.ts "$d"/src/__tests__/
 (cd "$d"; pnpm exec vitest run src/__tests__/utc.test.ts) > results/$d-utc.txt 2>&1
done
for arm in draft full lean lean full draft; do
  d=pg; if [ "$arm" = draft ]; then d=draft; fi
  cp wire.mjs "$d/"
  docker exec -i q96db psql -Xq -h /tmp -v ON_ERROR_STOP=1 postgres < reset.sql >/dev/null
  file=results/$arm-wire1.json
  if [ -s "$file" ]; then file=results/$arm-wire2.json; fi
  (cd "$d"; ARM=$arm node wire.mjs) > "$file"
done
cat input/sql/verify.sql boundary.sql | docker exec -i q96db psql -X -h /tmp -v ON_ERROR_STOP=1 postgres > results/sql.txt 2>&1
docker exec -i q96db psql -X -h /tmp -v ON_ERROR_STOP=1 postgres < team.sql
python make.py
python team.py
for arm in draft lean full; do
 d=pg; if [ "$arm" = draft ]; then d=draft; fi
 docker exec -i q96db psql -Xq -h /tmp -v ON_ERROR_STOP=1 postgres < reset.sql >/dev/null
 (cd "$d"; ARM="$arm" PROOF=1 pnpm exec tsx scripts/team.ts) > results/$arm-team.json
done
