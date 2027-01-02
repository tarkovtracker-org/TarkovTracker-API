set -eu
export CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
python clean.py
python stress.py
docker exec -i q96db psql -X -h /tmp -v ON_ERROR_STOP=1 postgres <pressure.sql
for PAUSE in off on; do
 for ARM in draft lean full; do
  export PAUSE ARM
  d=pg; if [ "$ARM" = draft ]; then d=draft; fi
  cp pressure.mjs "$d/"
  docker exec -i q96db psql -Xq -h /tmp -v ON_ERROR_STOP=1 postgres < reset.sql >/dev/null
  (cd "$d"; node pressure.mjs) > results/$ARM-$PAUSE.json
  docker exec q96db psql -XAt -h /tmp postgres -c "select calls,total_exec_time from pg_stat_statements where query like 'SELECT pg_sleep%' or query like 'SELECT pg_catalog.pg_sleep%'" >results/$ARM-$PAUSE.txt
 done
done
python clean.py
