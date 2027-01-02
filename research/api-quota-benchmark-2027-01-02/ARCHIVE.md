# Closed investigation: quota authority

This branch preserves the evidence from PR #96. No experiment is intended for
production deployment. Main remains on the existing Durable Object quota
authority. The four designs are current main DO, revised draft DO, atomic
Postgres reservation only, and atomic Postgres reservation plus transactional
usage. The readable fixture source and reports accompany the compressed full
lab (raw results included); see REPORT.md for the conclusion and README.md
inside the archive for reproduction. ARCHIVED-SHA256SUMS describes the complete
original archive, not the subset of unpacked files here. Extract the zip into
a separate empty directory before following the reproduction instructions.

All workload data and credentials in the lab are synthetic; no production data
or production endpoints were used. The SQL and experimental generated Worker
are intentionally outside the production source tree.
