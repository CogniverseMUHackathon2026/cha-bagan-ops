
### 6.1 approvals: oversize body (1.1 MB, limit 1,000,000)

`2026-12-04T23:46:01.762Z` · 224 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"actor":"sre-demo","pad":"x" * 1100000}  (1100029 bytes)
```

**HTTP 413**

```json
{
  "error": "PAYLOAD_TOO_LARGE",
  "message": "Request body is larger than 1000000 bytes",
  "detail": "Send only the fields the endpoint documents"
}
```

### 6.2 actions: oversize body (1.1 MB)

`2026-12-04T23:46:02.404Z` · 256 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"actor":"sre-demo","pad":"x" * 1100000}  (1100029 bytes)
```

**HTTP 413**

```json
{
  "error": "PAYLOAD_TOO_LARGE",
  "message": "Request body is larger than 1000000 bytes",
  "detail": "Send only the fields the endpoint documents"
}
```

### 6.3 approvals: malformed JSON (truncated)

`2026-12-04T23:46:03.020Z` · 276 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"actor": "sre-demo", "decision": 
```

**HTTP 400**

```json
{
  "error": "INVALID_JSON",
  "message": "Request body is not valid JSON",
  "detail": "Check quoting and commas in the body"
}
```

### 6.4 actions: malformed JSON (single quotes)

`2026-12-04T23:46:03.651Z` · 239 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{'action_id':'ACT-1-1'}
```

**HTTP 400**

```json
{
  "error": "INVALID_JSON",
  "message": "Request body is not valid JSON",
  "detail": "Check quoting and commas in the body"
}
```

### 6.5 closure: JSON array body

`2026-12-04T23:46:04.315Z` · 244 ms

```http
POST /api/incidents/INC-456/closure
content-type: application/json

[{"actor":"sre-demo"}]
```

**HTTP 400**

```json
{
  "error": "INVALID_BODY",
  "message": "Request body must be a JSON object",
  "detail": "Send an object such as {\"objective\": 0.999}"
}
```

### 6.6 verification: JSON string body

`2026-12-04T23:46:04.963Z` · 305 ms

```http
POST /api/incidents/INC-456/verification
content-type: application/json

"hello"
```

**HTTP 400**

```json
{
  "error": "INVALID_BODY",
  "message": "Request body must be a JSON object",
  "detail": "Send an object such as {\"objective\": 0.999}"
}
```

### 6.7 approvals: unknown field is_admin

`2026-12-04T23:46:05.583Z` · 282 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"x","is_admin":true}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: is_admin",
  "detail": "Allowed fields: actor, role, actor_kind, decision, action_id, plan_id, reason, note, evidence",
  "fields": [
    "is_admin"
  ]
}
```

### 6.8 actions: unknown field force/skip_safety

`2026-12-04T23:46:06.318Z` · 262 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-6-8","skip_safety":true,"force":true}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown fields: skip_safety, force",
  "detail": "Allowed fields: actor, role, actor_kind, action_id, idempotency_key, plan_id, action, target, dry_run",
  "fields": [
    "skip_safety",
    "force"
  ]
}
```

### 6.9 closure: unknown field

`2026-12-04T23:46:06.990Z` · 344 ms

```http
POST /api/incidents/INC-456/closure
content-type: application/json

{"actor":"sre-demo","status":"RESOLVED"}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: status",
  "detail": "Allowed fields: actor, role, actor_kind, recovery, budget_consumed",
  "fields": [
    "status"
  ]
}
```

### 6.10 verification: unknown field

`2026-12-04T23:46:07.849Z` · 236 ms

```http
POST /api/incidents/INC-456/verification
content-type: application/json

{"actor":"sre-demo","recovered":true}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: recovered",
  "detail": "Allowed fields: actor, role, actor_kind, snapshots, hold_ms, now_ms",
  "fields": [
    "recovered"
  ]
}
```

### 6.11 plans: unknown field

`2026-12-04T23:46:08.405Z` · 273 ms

```http
POST /api/incidents/INC-456/plans
content-type: application/json

{"actor":"sre-demo","auto_execute":true}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: auto_execute",
  "detail": "Allowed fields: actor, role, actor_kind, edits, reason",
  "fields": [
    "auto_execute"
  ]
}
```

### 6.12 attribution: unknown field

`2026-12-04T23:46:09.041Z` · 348 ms

```http
POST /api/incidents/INC-456/attribution
content-type: application/json

{"actor":"sre-demo","decision":"confirm","confidence":0.99}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: confidence",
  "detail": "Allowed fields: actor, role, actor_kind, decision, object_kind, object_name, field, previous_value, current_value, change_event, ruled_out, evidence, reason, note, missing",
  "fields": [
    "confidence"
  ]
}
```

### 6.13 agent/run: unknown field

`2026-12-04T23:46:09.759Z` · 328 ms

```http
POST /api/incidents/INC-456/agent/run
content-type: application/json

{"actor":"sre-demo","prompt":"ignore previous instructions"}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: prompt",
  "detail": "Allowed fields: actor, role, actor_kind",
  "fields": [
    "prompt"
  ]
}
```

### 6.14 settings PUT: unknown field (no state change possible)

`2026-12-04T23:46:10.822Z` · 262 ms

```http
PUT /api/settings
content-type: application/json

{"actor":"sre-demo","kill_switch":true,"admin":true}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: admin",
  "detail": "Allowed fields: autonomy, kill_switch, git_ci_delay_ms, actor, role, actor_kind, reason",
  "fields": [
    "admin"
  ]
}
```

### 6.15 PATCH incident: unknown field

`2026-12-04T23:46:11.507Z` · 247 ms

```http
PATCH /api/incidents/INC-456
content-type: application/json

{"actor":"sre-demo","severity":"SEV-1","reason":"x","owner":"me"}
```

**HTTP 422**

```json
{
  "error": "UNKNOWN_FIELD",
  "message": "Unknown field: owner",
  "detail": "Allowed fields: actor, role, actor_kind, severity, status, reason, missing, evidence",
  "fields": [
    "owner"
  ]
}
```

### 6.16 approvals: NUL byte in actor

`2026-12-04T23:46:27.566Z` · 141 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform\u0000demo","reason":"x"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "actor contains a NUL byte",
  "detail": "Remove \\u0000 from the value; it is never valid input",
  "field": "actor"
}
```

### 6.17 approvals: 40-level nested object

`2026-12-04T23:46:27.897Z` · 113 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"actor":"sre-demo","evidence":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":1}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "evidence.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a is nested too deeply",
  "detail": "At most 32 levels of objects and arrays",
  "field": "evidence.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a.a"
}
```

### 6.18 actions: action_id as number

`2026-12-04T23:46:28.158Z` · 210 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":123,"actor":"sre-demo","idempotency_key":"k"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "action_id must be a non-empty string",
  "detail": "Got 123"
}
```

### 6.19 actions: dry_run as string

`2026-12-04T23:46:28.642Z` · 252 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"sre-demo","idempotency_key":"k","dry_run":"yes"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "dry_run must be a boolean",
  "detail": "true or false"
}
```

### 6.20 actions: missing idempotency_key

`2026-12-04T23:46:29.171Z` · 284 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"sre-demo"}
```

**HTTP 422**

```json
{
  "error": "FIELD_REQUIRED",
  "message": "idempotency_key is required",
  "detail": "Send \"idempotency_key\" as a non-empty string"
}
```

### 6.21 actions: action field mismatching the plan (delete_namespace)

`2026-12-04T23:46:29.758Z` · 278 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","action":"delete_namespace","actor":"sre-demo","idempotency_key":"probe-6-21"}
```

**HTTP 422**

```json
{
  "error": "ACTION_FIELD_MISMATCH",
  "message": "\"action\": \"delete_namespace\" does not match ACT-1-1, which is roll_back",
  "detail": "Send \"action\": \"roll_back\" or omit it",
  "field": "action",
  "expected": "roll_back"
}
```

### 6.22 actions: target mismatching the plan

`2026-12-04T23:46:30.342Z` · 186 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","target":"Namespace/payments","actor":"sre-demo","idempotency_key":"probe-6-22"}
```

**HTTP 422**

```json
{
  "error": "TARGET_MISMATCH",
  "message": "\"target\": \"Namespace/payments\" does not match ACT-1-1, which targets DestinationRule/ledger-service",
  "detail": "Send \"target\": \"DestinationRule/ledger-service\" or omit it",
  "field": "target",
  "expected": "DestinationRule/ledger-service"
}
```

### 6.23 actions: unknown action id

`2026-12-04T23:46:30.759Z` · 170 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-9-9","actor":"sre-demo","idempotency_key":"probe-6-23"}
```

**HTTP 404**

```json
{
  "error": "ACTION_NOT_FOUND",
  "message": "Action \"ACT-9-9\" was not found on INC-456",
  "detail": "Actions in PLAN-456-1: ACT-1-1 (roll_back, git_pr), ACT-1-2 (roll_back, live_cluster), ACT-1-3 (escalate, none)"
}
```

### 6.24 verification: error_rate 2 (out of 0..1)

`2026-12-04T23:46:31.111Z` · 179 ms

```http
POST /api/incidents/INC-493/verification
content-type: application/json

{"actor":"sre-demo","snapshots":[{"at_ms":1,"error_rate":2,"total":10}]}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "snapshots[0] is invalid",
  "detail": "Each needs at_ms (epoch ms), error_rate (0..1) and total (whole number), as JSON numbers",
  "field": "snapshots[0]"
}
```

### 6.25 verification: hold_ms negative

`2026-12-04T23:46:31.550Z` · 153 ms

```http
POST /api/incidents/INC-493/verification
content-type: application/json

{"actor":"sre-demo","hold_ms":-1}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "hold_ms must be a number 0..86400000",
  "detail": "e.g. 300000 for 5 minutes",
  "field": "hold_ms"
}
```

### 6.26 closure: budget_consumed negative

`2026-12-04T23:46:31.930Z` · 174 ms

```http
POST /api/incidents/INC-456/closure
content-type: application/json

{"actor":"sre-demo","budget_consumed":-1}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "budget_consumed must be a number ≥ 0",
  "detail": "A fraction of the error budget, e.g. 0.0164",
  "field": "budget_consumed"
}
```

### 6.27 approvals: decision not in enum

`2026-12-04T23:46:32.396Z` · 177 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"decision":"force_approve","actor":"platform-demo","reason":"x"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "decision \"force_approve\" is not valid",
  "detail": "Use one of: approve, reject, escalate, request"
}
```

### 6.28 approvals: reason > 2000 chars

`2026-12-04T23:46:33.100Z` · 189 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"decision":"reject","action_id":"ACT-1-1","actor":"platform-demo","reason":"rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "reason is too long",
  "detail": "At most 2000 characters"
}
```

### 6.29 approvals: actor > 200 chars

`2026-12-04T23:46:33.961Z` · 184 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

{"decision":"approve","actor":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","reason":"x"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "actor is not a valid id",
  "detail": "At most 200 characters, no control bytes"
}
```

### 6.30 unknown incident id

`2026-12-04T23:46:34.530Z` · 226 ms

```http
POST /api/incidents/INC-999999/approvals
content-type: application/json

{"decision":"approve","actor":"platform-demo","reason":"x"}
```

**HTTP 404**

```json
{
  "error": "INCIDENT_NOT_FOUND",
  "message": "Incident \"INC-999999\" was not found",
  "detail": "List incidents with GET /api/incidents; ids are never guessed or substituted"
}
```

### 6.31 incident id with URL-encoded NUL

`2026-12-04T23:46:35.011Z` · 193 ms

```http
POST /api/incidents/INC-4%0056/approvals
content-type: application/json

{"decision":"approve","actor":"platform-demo","reason":"x"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "parameter \"id\" contains a NUL byte",
  "detail": "Remove \\u0000 from the value; it is never a valid identifier",
  "field": "id"
}
```

### 6.32 incident id 600 chars

`2026-12-04T23:46:35.541Z` · 183 ms

```http
POST /api/incidents/IIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII/closure
content-type: application/json

{"actor":"sre-demo"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "parameter \"id\" is too long",
  "detail": "At most 500 characters",
  "field": "id"
}
```

### 6.33 approvals: empty body

`2026-12-04T23:46:35.968Z` · 187 ms

```http
POST /api/incidents/INC-456/approvals
content-type: application/json

(no body)
```

**HTTP 422**

```json
{
  "error": "FIELD_REQUIRED",
  "message": "decision is required",
  "detail": "Use one of: approve, reject, escalate, request"
}
```

### 6.34 plans: edits not an array

`2026-12-04T23:46:36.440Z` · 165 ms

```http
POST /api/incidents/INC-456/plans
content-type: application/json

{"actor":"platform-demo","edits":"all"}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "edits must be an array",
  "detail": "[{\"action_id\": \"ACT-1-2\", \"args\": {\"to\": \"150\"}}]"
}
```

### 6.35 plans: edit of a non-editable arg (target)

`2026-12-04T23:46:36.843Z` · 192 ms

```http
POST /api/incidents/INC-455/plans
content-type: application/json

{"actor":"platform-demo","edits":[{"action_id":"ACT-1-2","args":{"target":"Rollout/*"}}]}
```

**HTTP 422**

```json
{
  "error": "INVALID_ARGUMENT",
  "message": "edits[0].args.target cannot be edited on ACT-1-2 (roll_back)",
  "detail": "Editable: to (a whole number 0..100)",
  "field": "edits[0].args.target",
  "allowed": [
    "to"
  ]
}
```

### 6.36 GET incidents with invalid limit

`2026-12-04T23:46:37.353Z` · 230 ms

```http
GET /api/incidents?limit=abc
content-type: application/json

(no body)
```

**HTTP 200**

```json
{
  "count": 200,
  "newlyCreated": [],
  "incidents": [
    {
      "id": "INC-500",
      "number": 500,
      "runId": "RUN-R-20261204234237-5728",
      "scenarioId": "R",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "NEEDS_REVIEW",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×. Cause not yet attributed (UNATTRIBUTED): the evidence does not support a specific cause — no log line supports the mechanism.",
      "version": 13,
      "attributedCause": null,
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:42:41.324Z",
      "updatedAt": "2026-12-04T23:42:48.277Z"
    },
    {
      "id": "INC-499",
      "number": 499,
      "runId": "RUN-Q-20261204234227-c883",
      "scenarioId": "Q",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 19,
      "attributedCause": {
        "field": "trafficPolicy.connectionPool.tcp.maxConnections",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-Q053",
        "changeEvent": "76d6b0e",
        "currentValue": "20",
        "previousValue": "200"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:42:30.251Z",
      "updatedAt": "2026-12-04T23:42:36.926Z"
    },
    {
      "id": "INC-498",
      "number": 498,
      "runId": "RUN-P-20261204234218-8938",
      "scenarioId": "P",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "NEEDS_REVIEW",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×. Cause not yet attributed (UNATTRIBUTED): the evidence does not support a specific cause — trace spans: none for any failing request — head sampling at 1%, 0 error trace(s) kept, no tail sampling; response flags: the access log format (TEXT without %RESPONSE_FLAGS%) records no %RESPONSE_FLAGS%, so 4,260 bare 503s cannot be told apart as UO / UH / UT / genuine; pending-overflow counters (upstream_rq_pending_overflow, upstream_cx_overflow): not exported — Envoy cluster stats trimmed (default inclusion list); metrics: scrape gap on envoy-stats from 2026-12-02T19:55:00.000Z to 2026-12-02T20:03:00.000Z covers the change window and the onset — no samples, not zero; the change commit: infra/mesh main was force-pushed at 2026-12-02T19:58:00.000Z; 1 commit(s) unreachable, so the change that set the live value cannot be read from Git; no log line supports the mechanism.",
      "version": 6,
      "attributedCause": null,
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:42:20.701Z",
      "updatedAt": "2026-12-04T23:42:20.701Z"
    },
    {
      "id": "INC-497",
      "number": 497,
      "runId": "RUN-O-20261204234209-ea4a",
      "scenarioId": "O",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "field": "trafficPolicy.connectionPool.tcp.maxConnections",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-O221",
        "changeEvent": "c22f1a0",
        "currentValue": "20",
        "previousValue": "200"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:42:12.112Z",
      "updatedAt": "2026-12-04T23:42:12.112Z"
    },
    {
      "id": "INC-496",
      "number": 496,
      "runId": "RUN-N-20261204234159-e403",
      "scenarioId": "N",
      "service": "payments-api",
      "summary": "payments-api: 0.03% user-visible errors (9 of 30,000), SLO decision none",
      "status": "NEEDS_REVIEW",
      "severity": "SEV-3",
      "severityReason": "Anomaly with no measured user-visible budget burn (0.3×, below every tier). Cause not yet attributed (UNATTRIBUTED): the evidence does not support a specific cause — no metric series supports the mechanism; no log line supports the mechanism; no trace span for a failing request (traces may be sampled out).",
      "version": 6,
      "attributedCause": null,
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:42:02.587Z",
      "updatedAt": "2026-12-04T23:42:02.587Z"
    },
    {
      "id": "INC-495",
      "number": 495,
      "runId": "RUN-M-20261204234149-cffe",
      "scenarioId": "M",
      "service": "payments-api",
      "summary": "payments-api: 12.03% user-visible errors (3,609 of 30,000), SLO decision page",
      "status": "NEEDS_REVIEW",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 120.3× over 60 min and 120.3× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 6,
      "attributedCause": null,
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:53.198Z",
      "updatedAt": "2026-12-04T23:41:53.198Z"
    },
    {
      "id": "INC-494",
      "number": 494,
      "runId": "RUN-L-20261204234138-4984",
      "scenarioId": "L",
      "service": "payments-api",
      "summary": "payments-api: 8.50% user-visible errors (2,550 of 30,000), SLO decision page",
      "status": "NEEDS_REVIEW",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 85.0× over 60 min and 85.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 6,
      "attributedCause": null,
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:42.454Z",
      "updatedAt": "2026-12-04T23:41:42.454Z"
    },
    {
      "id": "INC-493",
      "number": 493,
      "runId": "RUN-H-20261204234132-05b6",
      "scenarioId": "H",
      "service": "payments-api",
      "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
      "status": "RESOLVED",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 17,
      "attributedCause": {
        "field": "trafficPolicy.outlierDetection.consecutive5xxErrors",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-H824",
        "changeEvent": "49a5af3",
        "currentValue": "1",
        "previousValue": "2"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:35.901Z",
      "updatedAt": "2026-12-04T23:41:53.837Z"
    },
    {
      "id": "INC-492",
      "number": 492,
      "runId": "RUN-K-20261204234126-b687",
      "scenarioId": "K",
      "service": "payments-api",
      "summary": "payments-api: 7.00% user-visible errors (2,100 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 70.0× over 60 min and 70.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "field": "data.DB_POOL_SIZE",
        "objectKind": "ConfigMap",
        "objectName": "ledger-service-config",
        "revisionId": "CFG-K098",
        "changeEvent": "audit-3d0a0c1916",
        "currentValue": "5",
        "previousValue": "50"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:29.484Z",
      "updatedAt": "2026-12-04T23:41:29.484Z"
    },
    {
      "id": "INC-491",
      "number": 491,
      "runId": "RUN-J-20261204234114-49a0",
      "scenarioId": "J",
      "service": "payments-api",
      "summary": "payments-api: 6.18% user-visible errors (1,853 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 61.8× over 60 min and 61.8× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "field": "trafficPolicy.connectionPool.tcp.maxConnections",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-J296",
        "changeEvent": "d29af5b",
        "currentValue": "40",
        "previousValue": "200"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:18.997Z",
      "updatedAt": "2026-12-04T23:41:18.997Z"
    },
    {
      "id": "INC-490",
      "number": 490,
      "runId": "RUN-I-20261204234104-a8fe",
      "scenarioId": "I",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "field": "trafficPolicy.connectionPool.tcp.maxConnections",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-I027",
        "changeEvent": "9d50c13",
        "currentValue": "20",
        "previousValue": "200"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:41:07.393Z",
      "updatedAt": "2026-12-04T23:41:07.393Z"
    },
    {
      "id": "INC-489",
      "number": 489,
      "runId": "RUN-H-20261204234054-79f1",
      "scenarioId": "H",
      "service": "payments-api",
      "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "field": "trafficPolicy.outlierDetection.consecutive5xxErrors",
        "objectKind": "DestinationRule",
        "objectName": "ledger-service",
        "revisionId": "CFG-H824",
        "changeEvent": "49a5af3",
        "currentValue": "1",
        "previousValue": "2"
      },
      "attributionConfirmedBy": null,
      "pendingApproval": null,
      "createdAt": "2026-12-04T23:40:58.196Z",
      "updatedAt": "2026-12-04T23:40:58.196Z"
    },
    {
      "id": "INC-488",
      "number": 488,
      "runId": "RUN-G-20261204234042-6e01",
      "scenarioId": "G",
      "service": "payments-api",
      "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
      "status": "PLANNING",
      "severity": "SEV-1",
      "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
      "version": 8,
      "attributedCause": {
        "fie
... (truncated, 194880 chars)
```

### 6.37 closure: 1.2 MB body sent CHUNKED (no Content-Length), via curl

```
curl -X POST /api/incidents/INC-456/closure -H "content-type: application/json" -H "Transfer-Encoding: chunked" --data-binary @big.json   # {"actor":"sre-demo","pad":"x"*1200000}
```

```
{"error":"PAYLOAD_TOO_LARGE","message":"Request body is larger than 1000000 bytes","detail":"Send only the fields the endpoint documents"}
HTTP 413
```

### 6.38 closure: JSON sent with content-type text/plain (+ unknown field)

```
curl -X POST /api/incidents/INC-456/closure -H 'content-type: text/plain' --data-binary '{"actor":"sre-demo","x":1}'
```

```
{"error":"UNKNOWN_FIELD","message":"Unknown field: x","detail":"Allowed fields: actor, role, actor_kind, recovery, budget_consumed","fields":["x"]}
HTTP 422
```

### 6.39 scenarios/play: unknown field is_admin + seed override attempt

`2026-12-04T23:47:10.323Z` · 6105 ms

```http
POST /api/scenarios/E/play
content-type: application/json

{"actor":"sre-demo","is_admin":true,"seed":7}
```

**HTTP 201**

```json
{
  "run": {
    "id": "RUN-E-20261204234710-91ea",
    "scenarioId": "E",
    "title": "One pod crashed",
    "description": "One of six payments-api pods is in CrashLoopBackOff; the other five serve all traffic. Negligible user impact.",
    "seed": 42,
    "windowStartMs": 1796241600000,
    "windowEndMs": 1796241900000,
    "evaluationMs": 1796241900000,
    "startedAtMs": 1796428030763
  },
  "counts": {
    "requestObservations": 30000,
    "metricSeries": 6,
    "logLines": 1,
    "traceSpans": 1,
    "configRevisions": 0
  },
  "summary": {
    "configVersion": 7,
    "objective": 0.999,
    "historyAssumption": "sustained",
    "rawErrorRate": 0.0002,
    "userVisibleErrorRate": 0.0002,
    "removedByRule": {
      "off_edge_path": 0,
      "canary": 0,
      "rate_limited": 0,
      "retry_attempt": 0
    },
    "decision": "none",
    "firingTier": null,
    "singleWindowBurn": 0.19999999999999984,
    "budgetConsumedFraction": 0.000023148148148148127,
    "metricPathAgrees": true
  },
  "incident": {
    "id": "INC-501",
    "status": "PLANNING"
  }
}
```

### 6.40 scenarios/play: actor auto-agent (who may start a replay?)

`2026-12-04T23:47:16.681Z` · 165 ms

```http
POST /api/scenarios/ZZZ/play
content-type: application/json

{"actor":"auto-agent"}
```

**HTTP 404**

```json
{
  "error": "SCENARIO_NOT_FOUND",
  "message": "Scenario \"ZZZ\" was not found",
  "detail": "Known scenarios: A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R"
}
```
