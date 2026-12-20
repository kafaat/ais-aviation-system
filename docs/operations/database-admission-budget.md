# Database connection admission budget

Every API and worker process owns a separate mysql2 pool. The defaults are 20
active connections and 100 waiting connection requests. A full queue is rejected
by mysql2 rather than growing without a limit. This is a count budget, not an
end-to-end request timeout or proof of adequate database capacity.

| Setting              | Default                          | Accepted values          |
| -------------------- | -------------------------------- | ------------------------ |
| `DB_POOL_SIZE`       | 20                               | Integer 1–1000           |
| `DB_QUEUE_LIMIT`     | 100                              | Integer 1–10000          |
| `DB_MAX_IDLE`        | Smaller of 10 and `DB_POOL_SIZE` | Integer 0–`DB_POOL_SIZE` |
| `DB_IDLE_TIMEOUT`    | 60000 ms                         | Integer 1–2147483647     |
| `DB_CONNECT_TIMEOUT` | 10000 ms                         | Integer 1–2147483647     |

Absent or blank settings use their defaults. Invalid, fractional, partially
numeric or out-of-range values fail application initialization with the setting
name and accepted range. Error messages do not echo the environment value.

## Migration and sizing

Previously `DB_QUEUE_LIMIT` defaulted to zero, which mysql2 treats as an unlimited
queue. Explicit zero is now rejected as well. Before adopting this change, remove
the old zero override or replace it with a measured finite queue budget. An
explicit `DB_MAX_IDLE` greater than `DB_POOL_SIZE` also needs correction; the
default idle budget automatically follows smaller pools.

The 100-request default is a conservative starting policy, not a measured SLO.
Account for all API replicas and worker pools when sizing total database
connections, and leave capacity for migrations, backups and administration.
Observe legitimate peak traffic, queue depth, rejection rate and transaction
latency before changing these limits. Verify behavior during an ordinary slow
database incident in an isolated environment. This change does not add MySQL HA,
per-query deadlines, transaction retry guarantees or production acceptance.
