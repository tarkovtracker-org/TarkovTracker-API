set -eu
export PGHOST=/tmp PGDATABASE=postgres
initdb -D /tmp/data --no-locale --auth=trust >/dev/null
pg_ctl -D /tmp/data -l /tmp/log -o "-c listen_addresses='' -c unix_socket_directories=/tmp" -w start
cd /lab
psql -qX -v ON_ERROR_STOP=1 -f setup.sql -f quota.sql -f verify.sql
psql -X -c 'CREATE TABLE quota_lab.bench_outcomes (allowed boolean NOT NULL);'
pgbench -n -c 32 -j 4 -t 100 -f hot-account.pgbench.sql
psql -c 'SELECT allowed, count(*) FROM quota_lab.bench_outcomes GROUP BY 1'
for fn in authenticate_api_token authenticate_api_token_v2 authenticate_api_token_v2 authenticate_api_token; do
echo "SELECT public.$fn('fixture');" >/tmp/q.sql
echo "$fn"
PGOPTIONS='-c role=service_role' pgbench -n -M prepared -c 1 -t 4000 -f /tmp/q.sql
done
