# Availability health contract

The API's administrative health response now includes the separate authentication
service. Its `/auth/health` request uses a 1.5-second client deadline, below the
checked-in gateway's two-second probe timeout. A transport failure or unhealthy
response blocks API readiness. Error output uses a fixed code rather than an
upstream URL, credential or diagnostic response. This is a dependency readiness
check, not proof that a customer can log in end to end.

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

Database failure, Stripe configuration/mock failure, or authentication-service
failure keeps readiness closed. Public responses remain `{ready:true}` or a
generic 503; details remain admin-only. Liveness stays process-only and does not
contact any dependency. Open Stripe mode remains configuration-only; this change
never probes the external Stripe API and does not certify external payments.

The local HTTP regression suite checks public/admin responses, auth failure and
recovery, cache fallback and recovery, and liveness. It uses local fixtures and
mocked database/cache/auth dependencies. A separate local auth HTTP test verifies
that a hanging service is bounded by the requested health timeout. None of these
checks establishes production RPO/RTO, a live merchant contract, or end-to-end
login/booking/payment availability.
