set -eu
docker network create --internal q96lab
docker run --rm -d --name q96db --network q96lab --user postgres --entrypoint bash supabase/postgres:17.11.0.006 -ec 'initdb -D /tmp/data --no-locale --encoding=UTF8 --auth=trust >/dev/null; exec postgres -D /tmp/data -k /tmp -h "*" -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all -c track_io_timing=on -c track_functions=all -c synchronous_commit=on'
for i in $(seq 1 30); do if docker exec q96db pg_isready -h /tmp >/dev/null; then break; fi; sleep .4; done
cat input/sql/setup.sql input/sql/quota.sql accounting.sql lab.sql | docker exec -i q96db psql -qX -h /tmp -v ON_ERROR_STOP=1 postgres
docker run --rm -d --name q96rest --network q96lab -e PGRST_DB_URI=postgres://postgres@q96db/postgres -e PGRST_DB_ANON_ROLE=service_role -e PGRST_DB_POOL=32 postgrest/postgrest:v16.5
bash trust.sh
