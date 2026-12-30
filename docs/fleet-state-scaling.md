# Fleet-state scaling (Architecture #6)

This change keeps the existing single-document formats for compatibility and
bounds their work instead of attempting a risky shard migration.

- **Member cap:** `WEBUI_MEMBER_MAX` (256) caps normalized and persisted WebUI
  member rows. Registration beyond the cap returns
  `fleet member cap reached` instead of evicting a live member and its ops
  queue. Normalization also bounds the number of `pidAlive` checks performed
  while repairing an oversized document.
- **Bounded probes:** recycled-PID batch passes use at most 64 distinct PIDs
  per `ps`/PowerShell child and at most four concurrent probe children. Pair
  verdicts and raw per-PID results are memoized/in-flight deduplicated, so
  duplicate entries and different `submittedAt` values for one PID do not
  multiply probe fan-out.
- **Lock boundary:** slot acquire/borrow/unborrow/release and pending-prompt
  record/clear probe a lock-free snapshot first. The locked read-modify-write
  then applies only verdicts whose entry identity still matches. Fresh or
  changed entries are retained fail-safe, while cheap `pidAlive` and TTL checks
  still run inside the lock. Atomic slot/queue updates are therefore preserved
  without holding the settings lock during child-process fan-out.

## Remaining shard follow-up

A true WebUI member shard is **not implemented** in this change. When fleets
exceed the 256-member cap, the next migration should shard members by a stable
member key and migrate each member's ops queue with its row. Owner election and
any cross-shard operation must remain atomic; do not simply partition the JSON
without preserving those semantics. Until that migration lands, overflow
registration is refused and the cap remains the hard bound.
