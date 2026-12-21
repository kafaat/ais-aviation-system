# Background runtime availability

The Kubernetes background workloads declare CPU and memory requests/limits.
The initial budgets follow the existing production Compose configuration:

| Workload | CPU request / limit | Memory request / limit |
| -------- | ------------------- | ---------------------- |
| Worker   | 500m / 1000m        | 512Mi / 1Gi            |
| Auth     | 500m / 1000m        | 256Mi / 512Mi          |

These are deployment defaults, not measured capacity certification. Before a
rollout, include both auth replicas and the worker in node and namespace quota
planning. Review CPU throttling, memory use, OOM events and queue age under the
expected workload; adjust budgets deliberately rather than removing bounds.

Auth exposes two distinct public probes with no credential or customer data:

- `/auth/live` returns only `{"alive": true}` when the process can respond. It
  does not open a database session or call another service. Startup and liveness
  probes use this endpoint, so a database outage does not trigger a restart loop.
- `/auth/health` remains readiness: it queries the shared database and returns
  503 if that dependency fails. Failed readiness withdraws the pod from service
  traffic while the process remains available to recover.

The API no longer runs a `wait-for-db` init container that only slept for five
seconds. That container did not check a connection and introduced an unnecessary
image pull dependency. The existing API readiness probe continues to decide
whether the pod can receive traffic. Database migrations remain the deployment
pipeline's responsibility.

Worker replicas remain **one**. Adding replicas requires separate proof of
queue ownership, scheduler coordination and replay safety; this change does not
claim worker HA, cross-region failover, database HA or production RPO/RTO.

## Verification

`scripts/ci/test_background_runtime_contract.py` checks the committed probe and
resource contracts and the single-worker boundary. The existing worker probe
test executes its heartbeat command against fresh, stale and absent fixtures.
`auth-service/test_http_contract.py` exercises `/auth/live` and `/auth/health`
through the real ASGI stack with isolated SQLite and a controlled failed DB.
It also verifies that liveness never requests a database session.

These local checks do not prove Kubernetes scheduling, quota admission, resource
sizing or a live pod restart. A controlled staging rollout still needs those
observations before production acceptance.
