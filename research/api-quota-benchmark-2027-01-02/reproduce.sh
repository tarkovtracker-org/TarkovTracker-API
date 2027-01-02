set -euo pipefail
repo=$(realpath "$1")
test "$(node -v)" = v24.21.0
test "$(pnpm -v)" = 11.14.0
for pair in main:dd92bd9d7a462321f94954d48b755baf58bad126 draft:2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94 pg:2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94; do
 d=${pair%:*}; mkdir "$d"; git -C "$repo" archive "${pair#*:}" | tar -x -C "$d"
done
bash prepare.sh
python patch.py
python make.py
for c in q96db q96rest; do if docker inspect "$c" >/dev/null 2>&1; then echo "Container name in use"; exit 1; fi; done
if docker network inspect q96lab >/dev/null 2>&1; then echo "Network name in use"; exit 1; fi
if [ -d results ]; then mv results archived-results; fi
bash start.sh
trap 'bash stop.sh' EXIT
sleep 2
bash series.sh
bash paired.sh
bash post.sh
bash stress.sh
bash fault.sh
python clean.py
python summary.py
python verify.py
