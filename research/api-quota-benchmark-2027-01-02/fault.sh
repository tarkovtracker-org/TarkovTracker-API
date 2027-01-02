set -eu
export CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
python fault.py
for arm in draft lean full; do
 d=pg; if [ "$arm" = draft ]; then d=draft; fi
 docker exec -i q96db psql -Xq -h /tmp -v ON_ERROR_STOP=1 postgres < reset.sql >/dev/null
 (cd "$d"; ARM="$arm" PROOF=1 pnpm exec tsx scripts/fault.ts) > results/$arm-fault.json
done
