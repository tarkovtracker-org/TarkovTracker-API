ip=$(docker inspect -f '{{.NetworkSettings.Networks.q96lab.IPAddress}}' q96rest)
docker exec q96db bash -ec "echo 'host postgres postgres $ip/32 trust' >>/tmp/data/pg_hba.conf; pg_ctl -D /tmp/data reload"
docker restart q96rest >/dev/null
