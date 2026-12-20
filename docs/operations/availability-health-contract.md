# Availability health contract

The API's administrative health response now includes the separate authentication
service. Its `/auth/health` request uses a 1.5-second client deadline, below the
checked-in gateway's two-second probe timeout. A transport failure or unhealthy
response marks auth as `degraded` in the admin-only detail while the API remains
ready when its critical dependencies work. Requests that require authentication
still use their existing authorization path and fail normally if auth cannot
serve them; the health result never authorizes a request. Error output uses a
fixed code rather than an upstream URL, credential or diagnostic response. This
is an advisory dependency check, not proof that a customer can log in end to end.

Both healthy and degraded auth results are cached for two seconds from probe
completion, per API process. Concurrent callers share the same bounded probe;
cache hits do not extend the expiry. A backward clock adjustment invalidates
the sample. Recovery or a new outage can therefore take up to two seconds plus
the next bounded probe to appear in health detail. This cache is not shared
between replicas and does not cache login, token verification or permissions.

Cache state is explicit:

| Cache state                                | Detailed health                      | Public readiness                   |
| ------------------------------------------ | ------------------------------------ | ---------------------------------- |
| Redis working                              | healthy when other dependencies pass | ready                              |
| Redis unavailable, memory fallback working | degraded                             | ready when other dependencies pass |
| Cache failure without working fallback     | unhealthy                            | not ready                          |

Memory fallback retains the application's existing degraded operation contract;
removing all API instances from service solely because Redis is unavailable would
prevent that fallback from serving users. It does not preserve a globally shared
rate quota across processes. Operators still need to monitor degraded status and
measure capacity and consistency under their configured replica count.

Database failure, Stripe configuration/mock failure, or complete cache failure
keeps readiness closed. An auth-only outage leaves the API ready and its overall
health degraded. Public responses remain `{ready:true}` or a
generic 503; details remain admin-only. Liveness stays process-only and does not
contact any dependency. Open Stripe mode remains configuration-only; this change
never probes the external Stripe API and does not certify external payments.

The local HTTP regression suite checks public/admin responses, auth-only
degradation and recovery, cache fallback and recovery, and liveness. Unit cases
check positive/negative auth-cache expiry, concurrent probe sharing and recovery
after a rejected probe. It uses local fixtures and
mocked database/cache/auth dependencies. A separate local auth HTTP test verifies
that a hanging service is bounded by the requested health timeout. None of these
checks establishes production RPO/RTO, a live merchant contract, or end-to-end
login/booking/payment availability.
