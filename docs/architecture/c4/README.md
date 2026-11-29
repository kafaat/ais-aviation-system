# C4 architecture diagrams

[C4-PlantUML](https://github.com/plantuml-stdlib/C4-PlantUML) views of the AIS Aviation System, derived from the repository tree at `main` `1e8fd5d0` (v1.45.2). The counts in the diagrams (routers, services, pages, tables, queues, external hosts) were taken from the source tree, not from prose documentation; refresh them when the structure changes.

| Level              | File                                                                                       | Shows                                                                                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 · System context | [`ais-c4-context.puml`](ais-c4-context.puml) · [SVG](ais-c4-context.svg)                   | Users (traveler, agent/corporate, operations and admin staff, station staff/kiosk/bag drop) and the external systems the code integrates with: Stripe, alternate payment providers, Resend, Twilio, Hotelbeds, GDS/NDC partners, government and industry systems (transport not connected), observability. |
| 2 · Containers     | [`ais-c4-container.puml`](ais-c4-container.puml) · [SVG](ais-c4-container.svg)             | Web client, edge proxy, API server, background worker, migrator, staging acceptance runner, FastAPI auth service, MySQL, Redis, stripe-mock, and their protocols.                                                                                                                                          |
| 3 · API components | [`ais-c4-component-api.puml`](ais-c4-component-api.puml) · [SVG](ais-c4-component-api.svg) | Inside the API server: core and middleware, `appRouter`, the seven domain router groups, the service layer, data access, queue producers and the Stripe webhook handler.                                                                                                                                   |

Capability status words used in the diagrams (demo, blocked, acceptance pending) follow the implementation and acceptance table in [`CLAUDE.md`](../../../CLAUDE.md) and [`docs/operations/provider-acceptance.md`](../../operations/provider-acceptance.md).

Every element and relationship is traced to source in [`evidence-map.md`](evidence-map.md) with an observed / inferred / external status. Update the map together with the diagrams; a relationship without a source row does not belong in a diagram.

## Rendering

The `.puml` files use the C4 library bundled with PlantUML's standard library (`!include <C4/C4_Context>` etc.), so no network access is required. They also pin the built-in Smetana layout engine (`!pragma layout smetana`), which renders without Graphviz; with Graphviz installed you may remove that pragma for the default layout.

```sh
# PlantUML 1.2024.5 or newer (Java 17+)
java -jar plantuml.jar -tsvg docs/architecture/c4/*.puml
java -jar plantuml.jar -tpng docs/architecture/c4/*.puml
```

Commit the regenerated SVG next to the source when a diagram changes.
