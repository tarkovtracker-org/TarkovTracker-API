set -eu
docker stop -t 5 q96rest q96db
docker network rm q96lab
