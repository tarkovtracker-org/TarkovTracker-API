set -eu
for d in main draft pg; do
 (cd "$d"; git init -q; pnpm install --frozen-lockfile --offline --reporter=append-only > ../"$d".install; node scripts/prepare-contracts.mjs)
done
