set -eu
export ARM=$1 CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false
docker exec -i q96db psql -Xq -h /tmp -v ON_ERROR_STOP=1 postgres < reset.sql >/dev/null
d=$ARM; case $d in lean|full) d=pg;; esac
cd "$d"
pnpm exec tsx scripts/lab.ts
