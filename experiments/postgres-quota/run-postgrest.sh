#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "$0")" && pwd)"
name="quota-lab-$(date +%s)-$$"
db="$name-db"
rest="$name-rest"
cleanup() {
  docker rm -f -v "$rest" "$db" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create "$name" >/dev/null
docker run -d --name "$db" --network "$name" --network-alias quota-db \
  -e POSTGRES_PASSWORD=quota-lab-only postgres:16 >/dev/null

ready=0
for ((i=0; i<60; i++)); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -q; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]] || { echo "Postgres did not start" >&2; exit 1; }
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres < "$here/quota.sql"
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U postgres < "$here/postgrest-fixture.sql"

# A disposable random fixture signing secret, never a real credential.
fixture_secret="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
docker run -d --name "$rest" --network "$name" -p 127.0.0.1::3000 \
  -e PGRST_DB_URI=postgres://authenticator:quota-lab-only@quota-db:5432/postgres \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e "PGRST_JWT_SECRET=$fixture_secret" postgrest/postgrest:v16.5 >/dev/null
base="http://$(docker port "$rest" 3000/tcp)"
ready=0
for ((i=0; i<60; i++)); do
  if curl -fsS "$base/" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]] || { echo "PostgREST did not start" >&2; exit 1; }

export QUOTA_FIXTURE_SECRET="$fixture_secret" QUOTA_FIXTURE_BASE="$base"
python3 - "$@" <<'PY'
import base64
import datetime
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")

def call(token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token.decode("ascii")
    req = urllib.request.Request(
        os.environ["QUOTA_FIXTURE_BASE"] + "/rpc/consume_api_daily_quota",
        json.dumps({
            "p_user_id": "00000000-0000-0000-0000-000000000001",
            "p_kind": "read", "p_limit": 2,
        }).encode(),
        headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, None

status, _ = call()
assert status in (401, 403, 404), status
payload = json.dumps({"role": "service_role", "exp": int(time.time()) + 600}).encode()
unsigned = b64(b'{"typ":"JWT","alg":"HS256"}') + b"." + b64(payload)
signature = hmac.new(os.environ["QUOTA_FIXTURE_SECRET"].encode(), unsigned, hashlib.sha256)
jwt = unsigned + b"." + b64(signature.digest())
for allowed, remaining in [(True, 1), (True, 0), (False, 0)]:
    status, rows = call(jwt)
    assert status == 200 and isinstance(rows, list) and len(rows) == 1, (status, rows)
    row = rows[0]
    assert row["allowed"] is allowed and row["remaining"] == remaining, row
    reset = datetime.datetime.fromisoformat(row["reset_at"])
    assert reset.utcoffset() == datetime.timedelta(0) and reset.hour == 0 and reset.minute == 0, row
print("Verified PostgREST HTTP: anonymous denied; service role admitted 2, then denied; UTC reset intact.", flush=True)
if len(sys.argv) > 1:
    env = dict(os.environ, QUOTA_LAB_POSTGREST_ORIGIN=os.environ["QUOTA_FIXTURE_BASE"],
               QUOTA_LAB_POSTGREST_JWT=jwt.decode("ascii"))
    del env["QUOTA_FIXTURE_SECRET"]
    subprocess.run(sys.argv[1:], env=env, check=True)
PY
