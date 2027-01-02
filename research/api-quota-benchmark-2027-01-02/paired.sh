set -eu
mkdir -p results/pairs
for pair in full-5 draft-5 draft-6 full-6; do
 echo "$(date -u +%T) $pair"
 bash run.sh "${pair%-*}" > "results/pairs/$pair.json"
done
