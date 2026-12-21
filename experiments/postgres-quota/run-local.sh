#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "$0")" && pwd)"
bin="${PG_BINDIR:-}"
if [[ -z "$bin" ]]; then bin="$(pg_config --bindir)"; fi
work="$(mktemp -d /tmp/quota-lab.XXXXXXXX)"
cleanup() {
  "$bin/pg_ctl" -D "$work/data" -m fast stop >/dev/null 2>&1 || true
  case "$work" in /tmp/quota-lab.*) rm -rf -- "$work";; esac
}
trap cleanup EXIT

"$bin/initdb" -D "$work/data" --no-locale --auth=trust >/dev/null
"$bin/pg_ctl" -D "$work/data" -l "$work/log" -o "-c listen_addresses='' -c unix_socket_directories=$work" -w start >/dev/null
unset PGHOSTADDR PGPORT PGDATABASE PGUSER PGSERVICE PGOPTIONS PGSSLMODE
export PGHOST="$work" PGUSER="$(id -un)" PGDATABASE=postgres
p95() {
  awk '{print $3}' "$work"/"$1".* | sort -n | awk '{v[NR]=$1} END {
    if (!NR) exit 1;
    n=int((95*NR+99)/100);
    printf "p95 transaction latency = %.3f ms (%d samples)\n", v[n]/1000, NR;
  }'
}
psql() { "$bin/psql" -X -v ON_ERROR_STOP=1 "$@"; }

psql -Atc "show server_version;"
psql -f "$here/quota.sql" -f "$here/verify.sql"
psql -c 'CREATE TABLE quota_lab.bench_outcomes (allowed boolean NOT NULL);'

echo "Hot account: 32 clients, 3,200 attempts, exactly 1,000 must be admitted"
"$bin/pgbench" -n -l --log-prefix="$work/hot" -c 32 -j 4 -t 100 -f "$here/hot-account.pgbench.sql"
p95 hot
counts="$(psql -Atc "SELECT count(*) FILTER (WHERE allowed), count(*) FILTER (WHERE NOT allowed) FROM quota_lab.bench_outcomes")"
[[ "$counts" == '1000|2200' ]] || { echo "Unexpected results: $counts" >&2; exit 1; }
echo "Verified admitted|denied: $counts"

echo "Distributed accounts: 16 clients, 16,000 attempts across 10,000 synthetic keys"
"$bin/pgbench" -n -l --log-prefix="$work/distributed" -c 16 -j 4 -t 1000 -f "$here/distributed.pgbench.sql"
p95 distributed
total="$(psql -Atc "SELECT sum(used) FROM quota_lab.daily_usage WHERE user_id NOT IN ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000003')")"
[[ "$total" == 16000 ]] || { echo "Unexpected distributed total: $total" >&2; exit 1; }
echo "Verified distributed total: $total"
