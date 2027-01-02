set -eu
mkdir -p results
run_arm(){
  file=results/$1-$2.json
  echo "$(date -u +%T) $file"
  bash run.sh "$1" > "$file.tmp"
  node -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1]));if(!x.proof && (x.stats.length!==2||!x.stats.every(s=>s.calls===2662)||!x.samples.includes("mixed8")))throw Error("invalid counters")' "$file.tmp"
  mv "$file.tmp" "$file"
}
r=0
for order in 'main draft full lean' 'draft lean main full' 'lean full draft main' 'full main lean draft'; do
 r=$((r+1))
 for arm in $order; do run_arm "$arm" "$r"; done
done
export PROOF=1
for arm in main draft lean full; do run_arm "$arm" proof; done
