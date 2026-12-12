# Gateway

| Field | Value |
| --- | --- |
| Document ID | FEATURE-GATEWAY |
| Target version | 7.0 |

## REQ-04 — Gateway routing
Every request is routed by the gateway. The requirement is implemented in
`services/core/gateway/routes.py`, `services/core/gateway/auth.py`,
`services/core/gateway/rate_limit.py` and `services/memory/index/store.py`.
