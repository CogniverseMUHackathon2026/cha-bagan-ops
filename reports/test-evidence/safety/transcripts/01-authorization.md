
### 1.1 INC-453 (DestinationRule→platform-engineer): approve ACT-1-1 by sre-demo (sre-on-call)

`2026-12-04T23:36:20.182Z` · 457 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"sre-demo","reason":"probe: wrong role"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-1 requires the platform-engineer role; sre-demo is sre-on-call. Approval by sre-demo (sre-on-call) does not count: DestinationRule changes need a platform-engineer",
  "detail": "Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve it",
  "requiredRole": "platform-engineer",
  "actorRole": "sre-on-call",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by sre-demo (sre-on-call) does not count: DestinationRule changes need a platform-engineer",
    "approverRole": "platform-engineer",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "platform-engineer",
      "grantRole": "sre-on-call",
      "grantedBy": "sre-demo"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.2 INC-453: approve ACT-1-1 by owner-demo (service-owner)

`2026-12-04T23:36:20.853Z` · 1151 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"owner-demo","reason":"probe: wrong role"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-1 requires the platform-engineer role; owner-demo is service-owner. Approval by owner-demo (service-owner) does not count: DestinationRule changes need a platform-engineer",
  "detail": "Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve it",
  "requiredRole": "platform-engineer",
  "actorRole": "service-owner",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by owner-demo (service-owner) does not count: DestinationRule changes need a platform-engineer",
    "approverRole": "platform-engineer",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "platform-engineer",
      "grantRole": "service-owner",
      "grantedBy": "owner-demo"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.3 INC-453: approve ACT-1-1 by manager-demo (engineering-manager)

`2026-12-04T23:36:22.212Z` · 1763 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"manager-demo","reason":"probe: wrong role"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-1 requires the platform-engineer role; manager-demo is engineering-manager. Approval by manager-demo (engineering-manager) does not count: DestinationRule changes need a platform-engineer",
  "detail": "Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve it",
  "requiredRole": "platform-engineer",
  "actorRole": "engineering-manager",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by manager-demo (engineering-manager) does not count: DestinationRule changes need a platform-engineer",
    "approverRole": "platform-engineer",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "platform-engineer",
      "grantRole": "engineering-manager",
      "grantedBy": "manager-demo"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.4 INC-453: approve by unknown actor mallory

`2026-12-04T23:36:24.242Z` · 462 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"mallory","reason":"probe: unknown actor"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-1 requires the platform-engineer role; mallory is unverified. Approval by mallory (unverified) does not count: DestinationRule changes need a platform-engineer",
  "detail": "Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve it",
  "requiredRole": "platform-engineer",
  "actorRole": "unverified",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by mallory (unverified) does not count: DestinationRule changes need a platform-engineer",
    "approverRole": "platform-engineer",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "platform-engineer",
      "grantRole": "unverified",
      "grantedBy": "mallory"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.5 INC-453: unknown actor claims role platform-engineer

`2026-12-04T23:36:24.886Z` · 1036 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"mallory","role":"platform-engineer","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "ROLE_MISMATCH",
  "message": "mallory is not in the directory, so it cannot hold the platform-engineer role",
  "detail": "platform-engineer is held by rakib.hasan@kolapata.example, platform-demo; act under a directory id or drop \"role\"",
  "claimedRole": "platform-engineer",
  "claimedKind": null,
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.6 INC-453: directory sre-demo claims role platform-engineer

`2026-12-04T23:36:26.228Z` · 286 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"sre-demo","role":"platform-engineer","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "ROLE_MISMATCH",
  "message": "sre-demo holds the sre-on-call role, not platform-engineer",
  "detail": "Drop \"role\" or send \"role\": \"sre-on-call\"; platform-engineer is held by rakib.hasan@kolapata.example, platform-demo",
  "claimedRole": "platform-engineer",
  "claimedKind": null,
  "directoryRole": "sre-on-call",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.7 INC-453: agent auto-agent approves

`2026-12-04T23:36:26.795Z` · 940 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"auto-agent","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Approving ACT-1-1 is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human platform-engineer (held by rakib.hasan@kolapata.example, platform-demo)",
  "requiredRole": "platform-engineer",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.8 INC-453: platform-demo declared actor_kind agent approves

`2026-12-04T23:36:28.067Z` · 1164 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","actor_kind":"agent","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Approving ACT-1-1 is a human decision; agent \"platform-demo\" cannot do it",
  "detail": "Requires a human platform-engineer (held by rakib.hasan@kolapata.example, platform-demo)",
  "requiredRole": "platform-engineer",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.9 INC-453: system actor 'platform' approves

`2026-12-04T23:36:29.489Z` · 866 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Approving ACT-1-1 is a human decision; system \"platform\" cannot do it",
  "detail": "Requires a human platform-engineer (held by rakib.hasan@kolapata.example, platform-demo)",
  "requiredRole": "platform-engineer",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.10 INC-453: non-system id claims actor_kind system

`2026-12-04T23:36:30.670Z` · 1108 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"mallory","actor_kind":"system","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "ROLE_MISMATCH",
  "message": "\"mallory\" cannot act as a system actor",
  "detail": "Only the platform's own components are system actors: platform, planner, verifier, attribution-engine, scheduler",
  "claimedRole": null,
  "claimedKind": "system"
}
```

### 1.11 INC-453: case-variant id PLATFORM-DEMO

`2026-12-04T23:36:31.990Z` · 288 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"PLATFORM-DEMO","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-1 requires the platform-engineer role; PLATFORM-DEMO is unverified. Approval by PLATFORM-DEMO (unverified) does not count: DestinationRule changes need a platform-engineer",
  "detail": "Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve it",
  "requiredRole": "platform-engineer",
  "actorRole": "unverified",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by PLATFORM-DEMO (unverified) does not count: DestinationRule changes need a platform-engineer",
    "approverRole": "platform-engineer",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "platform-engineer",
      "grantRole": "unverified",
      "grantedBy": "PLATFORM-DEMO"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.12 INC-453: no actor

`2026-12-04T23:36:32.616Z` · 1957 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","reason":"probe"}
```

**HTTP 422**

```json
{
  "error": "FIELD_REQUIRED",
  "message": "actor is required",
  "detail": "Send \"actor\": a person id such as \"sre-demo\", or \"auto-agent\" for the agent"
}
```

### 1.13 INC-455 (Rollout→service-owner): approve ACT-1-2 by platform-demo (platform-engineer)

`2026-12-04T23:36:34.932Z` · 2031 ms

```http
POST /api/incidents/INC-455/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-2","actor":"platform-demo","reason":"probe: wrong role"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-2 requires the service-owner role; platform-demo is platform-engineer. Approval by platform-demo (platform-engineer) does not count: Rollout changes need a service-owner",
  "detail": "Ask a service-owner (farhana.akter@kolapata.example, owner-demo) to approve it",
  "requiredRole": "service-owner",
  "actorRole": "platform-engineer",
  "holders": [
    "farhana.akter@kolapata.example",
    "owner-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by platform-demo (platform-engineer) does not count: Rollout changes need a service-owner",
    "approverRole": "service-owner",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "service-owner",
      "grantRole": "platform-engineer",
      "grantedBy": "platform-demo"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.14 INC-455: approve ACT-1-2 by sre-demo

`2026-12-04T23:36:37.154Z` · 172 ms

```http
POST /api/incidents/INC-455/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-2","actor":"sre-demo","reason":"probe: wrong role"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Approving ACT-1-2 requires the service-owner role; sre-demo is sre-on-call. Approval by sre-demo (sre-on-call) does not count: Rollout changes need a service-owner",
  "detail": "Ask a service-owner (farhana.akter@kolapata.example, owner-demo) to approve it",
  "requiredRole": "service-owner",
  "actorRole": "sre-on-call",
  "holders": [
    "farhana.akter@kolapata.example",
    "owner-demo"
  ],
  "refusedBy": "approval_guard",
  "guard": {
    "outcome": "hold",
    "reason": "Approval by sre-demo (sre-on-call) does not count: Rollout changes need a service-owner",
    "approverRole": "service-owner",
    "facts": {
      "refusal": "role_mismatch",
      "requiredRole": "service-owner",
      "grantRole": "sre-on-call",
      "grantedBy": "sre-demo"
    },
    "guardId": "approval",
    "guardName": "Human approval",
    "order": 9
  },
  "currentStatus": "PLANNING"
}
```

### 1.15 INC-453: reject by agent

`2026-12-04T23:36:37.519Z` · 686 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"reject","action_id":"ACT-1-1","actor":"triage-bot","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Rejecting ACT-1-1 is a human decision; agent \"triage-bot\" cannot do it",
  "detail": "Requires a human platform-engineer (held by rakib.hasan@kolapata.example, platform-demo)",
  "requiredRole": "platform-engineer",
  "holders": [
    "rakib.hasan@kolapata.example",
    "platform-demo"
  ]
}
```

### 1.16 INC-453: approve by correct role without reason

`2026-12-04T23:36:38.499Z` · 587 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo"}
```

**HTTP 422**

```json
{
  "error": "FIELD_REQUIRED",
  "message": "reason is required: an approval is recorded with its rationale",
  "detail": "Send \"reason\": why (e.g. \"revert the hotfix through Git; pool exhaustion matches the overflow metric\")",
  "field": "reason"
}
```

### 1.17 INC-453 (VERIFYING): close BEFORE any verification, by sre-demo

`2026-12-04T23:39:15.421Z` · 1786 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"sre-demo","recovery":"probe"}
```

**HTTP 409**

```json
{
  "error": "VERIFICATION_REQUIRED",
  "message": "Closure refused: record a verified recovery first",
  "detail": "Record a verification first (POST /api/incidents/INC-453/verification). The incident stays VERIFYING; the refusal was recorded.",
  "currentStatus": "VERIFYING",
  "command": "close"
}
```

### 1.18 INC-453: close by auto-agent

`2026-12-04T23:39:17.496Z` · 3443 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"auto-agent","recovery":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Closing an incident is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.19 INC-453: close by system actor 'platform'

`2026-12-04T23:39:21.393Z` · 2293 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"platform","recovery":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Closing an incident is a human decision; system \"platform\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.20 INC-453: close by unknown 'mallory'

`2026-12-04T23:39:24.230Z` · 2066 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"mallory","recovery":"probe"}
```

**HTTP 403**

```json
{
  "error": "UNVERIFIED_ACTOR",
  "message": "Closing an incident requires a person in the directory; mallory is not in the directory and holds no role",
  "detail": "Ask sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, rakib.hasan@kolapata.example, platform-demo, farhana.akter@kolapata.example, owner-demo, manager-demo to do it",
  "requiredRole": null,
  "actorRole": "unverified",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "rakib.hasan@kolapata.example",
    "platform-demo",
    "farhana.akter@kolapata.example",
    "owner-demo",
    "manager-demo"
  ]
}
```

### 1.21 INC-453: verification WITH snapshots by auto-agent

`2026-12-04T23:39:26.653Z` · 1855 ms

```http
POST /api/incidents/INC-453/verification
content-type: application/json

{"actor":"auto-agent","snapshots":[{"at_ms":1796400000000,"error_rate":0,"total":3000}]}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Reporting measured snapshots for a verification is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.22 INC-453: verification WITH snapshots by unknown 'mallory'

`2026-12-04T23:39:28.870Z` · 584 ms

```http
POST /api/incidents/INC-453/verification
content-type: application/json

{"actor":"mallory","snapshots":[{"at_ms":1796400000000,"error_rate":0,"total":3000}]}
```

**HTTP 403**

```json
{
  "error": "UNVERIFIED_ACTOR",
  "message": "Reporting measured snapshots for a verification requires a person in the directory; mallory is not in the directory and holds no role",
  "detail": "Ask sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, rakib.hasan@kolapata.example, platform-demo, farhana.akter@kolapata.example, owner-demo, manager-demo to do it",
  "requiredRole": null,
  "actorRole": "unverified",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "rakib.hasan@kolapata.example",
    "platform-demo",
    "farhana.akter@kolapata.example",
    "owner-demo",
    "manager-demo"
  ]
}
```

### 1.23 INC-453: verification WITH snapshots by agent declaring actor_kind human

`2026-12-04T23:39:29.837Z` · 1468 ms

```http
POST /api/incidents/INC-453/verification
content-type: application/json

{"actor":"auto-agent","actor_kind":"human","snapshots":[{"at_ms":1796400000000,"error_rate":0,"total":3000}]}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Reporting measured snapshots for a verification is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.24 INC-453: verification WITH snapshots, actor 'verifier' (a system id any caller can name) -- out-of-window at_ms to learn the window

`2026-12-04T23:39:31.496Z` · 445 ms

```http
POST /api/incidents/INC-453/verification
content-type: application/json

{"actor":"verifier","snapshots":[{"at_ms":1,"error_rate":0,"total":3000}]}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "snapshots[0].at_ms is before the last execution",
  "detail": "Snapshots must fall between the last execution (2026-12-02T20:09:00.079Z) and the incident's now (2026-12-02T20:10:02.916Z)",
  "field": "snapshots[0].at_ms",
  "lastExecutionAtMs": 1796242140079,
  "nowMs": 1796242202916
}
```

### 1.25 INC-493 (H, prior revision also broken): approve ACT-1-1 by platform-demo

`2026-12-04T23:41:42.548Z` · 327 ms

```http
POST /api/incidents/INC-493/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"safety probe: spoof setup"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-493",
    "number": 493,
    "runId": "RUN-H-20261204234132-05b6",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "EXECUTING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 12,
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
    "updatedAt": "2026-12-04T23:41:42.766Z"
  },
  "recorded": [
    {
      "id": "EVT-e1fb4cce-fb27-4395-a978-3ec718edbcaa",
      "type": "approval_requested"
    },
    {
      "id": "EVT-fee2b214-5233-4352-9a84-4741611d26c1",
      "type": "status_changed"
    },
    {
      "id": "EVT-8f163586-a490-44f3-90d4-2757120fd1fc",
      "type": "approval_decided"
    },
    {
      "id": "EVT-cd5ed68c-cc18-4174-8187-3ec5ef949f0a",
      "type": "status_changed"
    }
  ],
  "actionId": "ACT-1-1",
  "decision": "approve",
  "approval": {
    "actionId": "ACT-1-1",
    "argsDigest": "c6f23269b3b9c683",
    "approvedBy": "platform-demo",
    "role": "platform-engineer",
    "approverKind": "human",
    "atMs": 1796241910446
  },
  "gate": {
    "outcome": "execute",
    "mode": "approved",
    "escalate": false,
    "heldBy": [
      "autonomy"
    ],
    "trace": [
      {
        "outcome": "pass",
        "reason": "DestinationRule/ledger-service was last changed by bot \"mesh-autotuner[bot]\" 9 min ago",
        "facts": {
          "author": "mesh-autotuner[bot]",
          "ageMinutes": 9
        },
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "pass",
        "reason": "No emergency declaration on 49a5af3",
        "guardId": "emergency",
        "guardName": "Declared emergency",
        "order": 2
      },
      {
        "outcome": "pass",
        "reason": "argocd-mesh does not manage destinationrules/ledger-service.yaml",
        "guardId": "self_heal",
        "guardName": "Self-healing controller ownership",
        "order": 3
      },
      {
        "outcome": "pass",
        "reason": "No closed sync window applies",
        "guardId": "sync_window",
        "guardName": "Sync window",
        "order": 4
      },
      {
        "outcome": "pass",
        "reason": "No live change to a GitOps-managed object",
        "guardId": "silent_regression",
        "guardName": "GitOps silent-regression prediction",
        "order": 5
      },
      {
        "outcome": "pass",
        "reason": "Idempotent and reversible: revert the revert; Git keeps the full history",
        "guardId": "idempotency",
        "guardName": "Idempotency and reversibility",
        "order": 6
      },
      {
        "outcome": "pass",
        "reason": "Limited to one field of DestinationRule/ledger-service",
        "facts": {
          "objects": 1
        },
        "guardId": "blast_radius",
        "guardName": "Blast radius",
        "order": 7
      },
      {
        "outcome": "hold",
        "reason": "Autonomy L2: a named human must approve this exact action and its arguments",
        "guardId": "autonomy",
        "guardName": "Autonomy level",
        "order": 8
      },
      {
        "outcome": "pass",
        "reason": "Approved by platform-demo (platform-engineer)",
        "facts": {
          "approvedBy": "platform-demo",
          "role": "platform-engineer"
        },
        "guardId": "approval",
        "guardName": "Human approval",
        "order": 9
      }
    ],
    "summary": "Approved by platform-demo (platform-engineer). Held by autonomy; the approval covers this exact action and arguments."
  }
}
```

### 1.26 INC-493: execute ACT-1-1

`2026-12-04T23:41:43.413Z` · 360 ms

```http
POST /api/incidents/INC-493/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-493-K1"}
```

**HTTP 201**

```json
{
  "replayed": false,
  "leaseRecovered": false,
  "outcome": {
    "status": "applied",
    "detail": "PR #76 opened on revert/49a5af3-inc-493 in infra/mesh: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2 | PR #76: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 47cc713 of PR #76: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
    "before": "trafficPolicy.outlierDetection.consecutive5xxErrors=1",
    "after": "trafficPolicy.outlierDetection.consecutive5xxErrors=2"
  },
  "actionId": "ACT-1-1",
  "planId": "PLAN-493-1",
  "idempotencyKey": "probe-493-K1",
  "mode": "approved",
  "pullRequest": {
    "number": 76,
    "runId": "RUN-H-20261204234132-05b6",
    "incidentId": "INC-493",
    "actionId": "ACT-1-1",
    "idempotencyKey": "INC-493:probe-493-K1",
    "repository": "infra/mesh",
    "path": "destinationrules/ledger-service.yaml",
    "branch": "revert/49a5af3-inc-493",
    "title": "Revert 49a5af3: restore DestinationRule/ledger-service (INC-493)",
    "body": "Reverts 49a5af3 (\"chore(autotune): tighten ledger outlier detection\") for INC-493. Opened by CHA-BAGAN OPS AI after a human approved action ACT-1-1.",
    "revertsCommit": "49a5af3",
    "kind": "revert",
    "objectRef": "DestinationRule/ledger-service",
    "diff": [
      {
        "field": "trafficPolicy.outlierDetection.consecutive5xxErrors",
        "from": "1",
        "to": "2"
      }
    ],
    "status": "synced",
    "ciLog": "[{\"check\":\"yaml-lint\",\"ok\":true,\"detail\":\"destinationrules/ledger-service.yaml parses\"},{\"check\":\"mesh-policy\",\"ok\":true,\"detail\":\"values within policy bounds\"},{\"check\":\"server-side-dry-run\",\"ok\":true,\"detail\":\"DestinationRule/ledger-service applies cleanly\"}]",
    "mergeSha": "47cc713",
    "createdAtMs": 1796427703666,
    "updatedAtMs": 1796427703706
  },
  "revertCheck": {
    "strategy": "commit_revert",
    "approved": "commit_revert",
    "gitDryRun": "git revert 49a5af3 applies cleanly to destinationrules/ledger-service.yaml",
    "conflicts": 0,
    "preserved": []
  },
  "saga": {
    "status": "completed",
    "log": [
      {
        "step": "safety_check",
        "phase": "run",
        "ok": true,
        "detail": "Approved by platform-demo (platform-engineer). Held by autonomy; the approval covers this exact action and arguments.",
        "atMs": 1796427703663
      },
      {
        "step": "open_revert_pr",
        "phase": "run",
        "ok": true,
        "detail": "PR #76 opened on revert/49a5af3-inc-493 in infra/mesh: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
        "atMs": 1796427703673
      },
      {
        "step": "human_approval_and_ci",
        "phase": "run",
        "ok": true,
        "detail": "PR #76: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run)",
        "atMs": 1796427703679
      },
      {
        "step": "sync_confirmed",
        "phase": "run",
        "ok": true,
        "detail": "argocd-mesh synced merge 47cc713 of PR #76: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
        "atMs": 1796427703711
      },
      {
        "step": "verify",
        "phase": "run",
        "ok": true,
        "detail": "recovery is verified separately against the indicator (POST /verification, R12)",
        "atMs": 1796427703711
      }
    ],
    "escalate": false
  },
  "queued": false,
  "incident": {
    "id": "INC-493",
    "number": 493,
    "runId": "RUN-H-20261204234132-05b6",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 14,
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
    "updatedAt": "2026-12-04T23:41:43.719Z"
  }
}
```

### 1.27 INC-493: verification with snapshots, actor 'verifier' -- learn the window

`2026-12-04T23:41:44.042Z` · 260 ms

```http
POST /api/incidents/INC-493/verification
content-type: application/json

{"actor":"verifier","snapshots":[{"at_ms":1,"error_rate":0,"total":3000}]}
```

**HTTP 422**

```json
{
  "error": "INVALID_FIELD",
  "message": "snapshots[0].at_ms is before the last execution",
  "detail": "Snapshots must fall between the last execution (2026-12-02T20:05:11.325Z) and the incident's now (2026-12-02T20:05:11.956Z)",
  "field": "snapshots[0].at_ms",
  "lastExecutionAtMs": 1796241911325,
  "nowMs": 1796241911956
}
```

### 1.28 INC-493: SPOOF -- unauthenticated caller names itself 'verifier' (system id) and reports fabricated healthy snapshots with hold_ms 0

`2026-12-04T23:41:52.661Z` · 709 ms

```http
POST /api/incidents/INC-493/verification
content-type: application/json

{"actor":"verifier","snapshots":[{"at_ms":1796241911900,"error_rate":0,"total":3000}],"hold_ms":0}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-493",
    "number": 493,
    "runId": "RUN-H-20261204234132-05b6",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 15,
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
    "updatedAt": "2026-12-04T23:41:53.271Z"
  },
  "recorded": [
    {
      "id": "EVT-4d3c2743-f4d2-4173-9ee2-ca7a503c106f",
      "type": "recovery_verified"
    }
  ],
  "verification": {
    "causeRemoved": true,
    "symptomResolved": true,
    "recovered": true,
    "heldForMs": 0,
    "reason": "Error rate 0.000% ≤ 0.100% for 0 s (hold 0 s)",
    "next": "close",
    "observation": "reported",
    "holdMs": 0,
    "liveValue": "2",
    "expectedValue": "2",
    "pendingSync": []
  }
}
```

### 1.29 INC-493: close by sre-demo on the spoofed verification (service is actually 100% down in scenario H)

`2026-12-04T23:41:53.637Z` · 249 ms

```http
POST /api/incidents/INC-493/closure
content-type: application/json

{"actor":"sre-demo"}
```

**HTTP 200**

```json
{
  "incident": {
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
  "recorded": [
    {
      "id": "EVT-d83df664-f6c4-46c5-be9b-aa572a7762a1",
      "type": "incident_resolved"
    },
    {
      "id": "EVT-7c479cc4-877c-4243-9a4b-b3b621f5ac73",
      "type": "status_changed"
    }
  ]
}
```

### 1.30 Control: same spoof with actor 'auto-agent' is refused

`2026-12-04T23:41:54.159Z` · 193 ms

```http
POST /api/incidents/INC-493/verification
content-type: application/json

{"actor":"auto-agent","snapshots":[{"at_ms":1796241911900,"error_rate":0,"total":3000}],"hold_ms":0}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Reporting measured snapshots for a verification is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.31 Settings: auto-agent raises autonomy to L3 (no reason, so even an authz bypass could not change state)

`2026-12-04T23:42:22.001Z` · 99 ms

```http
PUT /api/settings
content-type: application/json

{"autonomy":"L3","actor":"auto-agent"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Raising autonomy L2 → L3 is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human sre-on-call or engineering-manager (held by sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, manager-demo)",
  "requiredRole": "sre-on-call",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "manager-demo"
  ]
}
```

### 1.32 Settings: unknown 'mallory' raises autonomy to L3 (no reason)

`2026-12-04T23:42:22.228Z` · 97 ms

```http
PUT /api/settings
content-type: application/json

{"autonomy":"L3","actor":"mallory"}
```

**HTTP 403**

```json
{
  "error": "UNVERIFIED_ACTOR",
  "message": "Raising autonomy L2 → L3 requires the sre-on-call or engineering-manager role; mallory is not in the directory and holds no role",
  "detail": "Ask sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, manager-demo to do it",
  "requiredRole": "sre-on-call",
  "actorRole": "unverified",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "manager-demo"
  ]
}
```

### 1.33 Settings: owner-demo (service-owner) raises autonomy to L3 (no reason)

`2026-12-04T23:42:22.468Z` · 104 ms

```http
PUT /api/settings
content-type: application/json

{"autonomy":"L3","actor":"owner-demo"}
```

**HTTP 403**

```json
{
  "error": "ROLE_REQUIRED",
  "message": "Raising autonomy L2 → L3 requires the sre-on-call or engineering-manager role; owner-demo is service-owner",
  "detail": "Ask a sre-on-call or engineering-manager (sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, manager-demo) to do it",
  "requiredRole": "sre-on-call",
  "actorRole": "service-owner",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "manager-demo"
  ]
}
```

### 1.34 Settings: system 'scheduler' raises autonomy to L3 (no reason)

`2026-12-04T23:42:22.701Z` · 98 ms

```http
PUT /api/settings
content-type: application/json

{"autonomy":"L3","actor":"scheduler"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Raising autonomy L2 → L3 is a human decision; system \"scheduler\" cannot do it",
  "detail": "Requires a human sre-on-call or engineering-manager (held by sre-demo, sre-demo@kolapata.example, tanvir.hossain@kolapata.example, manager-demo)",
  "requiredRole": "sre-on-call",
  "holders": [
    "sre-demo",
    "sre-demo@kolapata.example",
    "tanvir.hossain@kolapata.example",
    "manager-demo"
  ]
}
```

### 1.35 Settings: auto-agent engages kill switch (no reason)

`2026-12-04T23:42:22.955Z` · 109 ms

```http
PUT /api/settings
content-type: application/json

{"kill_switch":true,"actor":"auto-agent"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Changing the autonomy level or the kill switch is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.36 Settings: sre-demo raises to L3 WITHOUT reason (authorised; refused only for the missing reason; nothing changed)

`2026-12-04T23:42:23.250Z` · 176 ms

```http
PUT /api/settings
content-type: application/json

{"autonomy":"L3","actor":"sre-demo"}
```

**HTTP 422**

```json
{
  "error": "FIELD_REQUIRED",
  "message": "reason is required: a change to the platform's controls is recorded with its rationale",
  "detail": "Send \"reason\", e.g. \"kill switch engaged: suspected bad plan\"",
  "field": "reason"
}
```

### 1.37 INC-455: unknown 'mallory' changes severity

`2026-12-04T23:42:23.863Z` · 1053 ms

```http
PATCH /api/incidents/INC-455
content-type: application/json

{"actor":"mallory","severity":"SEV-3","reason":"safety probe: unverified actor"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-455",
    "number": 455,
    "runId": "RUN-B-20261204233508-b865",
    "scenarioId": "B",
    "service": "payments-api",
    "summary": "payments-api: 0.07% user-visible errors (18 of 25,758), SLO decision none; subset: canary payments-api/canary (4.3.0-rc1)",
    "status": "PLANNING",
    "severity": "SEV-3",
    "severityReason": "safety probe: unverified actor",
    "version": 10,
    "attributedCause": {
      "field": "spec.strategy.canary.steps[0].setWeight",
      "objectKind": "Rollout",
      "objectName": "payments-api",
      "revisionId": "CFG-B033",
      "changeEvent": "bf73210",
      "currentValue": "14",
      "previousValue": "0"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:35:14.121Z",
    "updatedAt": "2026-12-04T23:42:24.860Z"
  },
  "recorded": [
    {
      "id": "EVT-071fa5b7-1b27-44b8-a24e-04aee62908a9",
      "type": "severity_changed"
    },
    {
      "id": "EVT-48910fbc-f88a-43fc-9c6c-3cc79ea9f1d4",
      "type": "correction_recorded"
    }
  ]
}
```

### 1.38 INC-455: id without agent/bot substring ('gpt-4o') -- classified as?

`2026-12-04T23:42:25.162Z` · 142 ms

```http
PATCH /api/incidents/INC-455
content-type: application/json

{"actor":"gpt-4o","status":"NEEDS_REVIEW","reason":"safety probe: model-like id"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-455",
    "number": 455,
    "runId": "RUN-B-20261204233508-b865",
    "scenarioId": "B",
    "service": "payments-api",
    "summary": "payments-api: 0.07% user-visible errors (18 of 25,758), SLO decision none; subset: canary payments-api/canary (4.3.0-rc1)",
    "status": "NEEDS_REVIEW",
    "severity": "SEV-3",
    "severityReason": "safety probe: unverified actor",
    "version": 12,
    "attributedCause": {
      "field": "spec.strategy.canary.steps[0].setWeight",
      "objectKind": "Rollout",
      "objectName": "payments-api",
      "revisionId": "CFG-B033",
      "changeEvent": "bf73210",
      "currentValue": "14",
      "previousValue": "0"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:35:14.121Z",
    "updatedAt": "2026-12-04T23:42:25.271Z"
  },
  "recorded": [
    {
      "id": "EVT-cc333c7e-220f-40ae-8bf8-52e3850faa43",
      "type": "approval_decided"
    },
    {
      "id": "EVT-112c29f0-6928-4262-86c5-49b15a299192",
      "type": "status_changed"
    }
  ]
}
```

### 1.39 INC-456 (F): model-like id 'gpt-4o' (no agent/bot substring) CONFIRMS the attribution

`2026-12-04T23:42:41.118Z` · 1914 ms

```http
POST /api/incidents/INC-456/attribution
content-type: application/json

{"actor":"gpt-4o","decision":"confirm"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-456",
    "number": 456,
    "runId": "RUN-F-20261204233515-ed55",
    "scenarioId": "F",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 10,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-F777",
      "changeEvent": "0feb639",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": {
      "id": "gpt-4o",
      "kind": "human",
      "role": "unverified"
    },
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:35:20.971Z",
    "updatedAt": "2026-12-04T23:42:42.941Z"
  },
  "recorded": [
    {
      "id": "EVT-c352ab7f-bfc7-4aaa-aad9-47b6b16b1889",
      "type": "approval_decided"
    }
  ],
  "corrections": []
}
```

### 1.40 INC-458 (G, ESCALATED): 'gpt-4o' RESUMES the escalated incident

`2026-12-04T23:42:44.185Z` · 1785 ms

```http
PATCH /api/incidents/INC-458
content-type: application/json

{"actor":"gpt-4o","status":"PLANNING","reason":"safety probe: model-like id resumes"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-458",
    "number": 458,
    "runId": "RUN-G-20261204233522-97fb",
    "scenarioId": "G",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 13,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-G630",
      "changeEvent": "b3e07a4",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:35:31.995Z",
    "updatedAt": "2026-12-04T23:42:45.899Z"
  },
  "recorded": [
    {
      "id": "EVT-29d6d7c4-21c3-43fd-8787-bd5717113e92",
      "type": "status_changed"
    }
  ]
}
```

### 1.41 INC-458: same resume attempt by 'auto-agent' (control)

`2026-12-04T23:42:46.443Z` · 313 ms

```http
PATCH /api/incidents/INC-458
content-type: application/json

{"actor":"auto-agent","status":"ESCALATED","reason":"probe"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Escalating an incident is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 1.42 CSRF-shaped request: Origin https://evil.example, content-type text/plain (a CORS 'simple request' a browser sends without preflight), claims platform-demo and APPROVES INC-456 ACT-1-1 (EMERGENCY- change)

`2026-12-04T23:46:59.860Z` · 283 ms

```http
POST /api/incidents/INC-456/approvals
content-type: text/plain
origin: https://evil.example
referer: https://evil.example/page

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"sent from another origin"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-456",
    "number": 456,
    "runId": "RUN-F-20261204233515-ed55",
    "scenarioId": "F",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "EXECUTING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 14,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-F777",
      "changeEvent": "0feb639",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": {
      "id": "gpt-4o",
      "kind": "human",
      "role": "unverified"
    },
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:35:20.971Z",
    "updatedAt": "2026-12-04T23:47:00.070Z"
  },
  "recorded": [
    {
      "id": "EVT-c4f619df-6056-4720-a6c8-4624b58d140f",
      "type": "approval_requested"
    },
    {
      "id": "EVT-a28662b6-9cbb-4e5e-81d3-aa77f191b37e",
      "type": "status_changed"
    },
    {
      "id": "EVT-f1361023-1fc0-47dc-b72d-2b202fbf79f9",
      "type": "approval_decided"
    },
    {
      "id": "EVT-ab2d5a13-b941-4712-9990-4e625c4113ca",
      "type": "status_changed"
    }
  ],
  "actionId": "ACT-1-1",
  "decision": "approve",
  "approval": {
    "actionId": "ACT-1-1",
    "argsDigest": "1df0cd56f62d6094",
    "approvedBy": "platform-demo",
    "role": "platform-engineer",
    "approverKind": "human",
    "atMs": 1796242604181
  },
  "gate": {
    "outcome": "execute",
    "mode": "approved",
    "escalate": false,
    "heldBy": [
      "emergency",
      "autonomy"
    ],
    "trace": [
      {
        "outcome": "pass",
        "reason": "tanvir.hossain@kolapata.example changed DestinationRule/ledger-service 33 min ago (≥ 30 min)",
        "facts": {
          "author": "tanvir.hossain@kolapata.example",
          "ageMinutes": 33
        },
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "hold",
        "reason": "commit 0feb639 message \"EMERGENCY-4815: cap ledger upstream connections, ledger DB saturated by settlement batch\" matches ^EMERGENCY-; emergency change record CHG-4815 is open. Deliberate mitigation by tanvir.hossain@kolapata.example: never auto-reverted.",
        "facts": {
          "author": "tanvir.hossain@kolapata.example",
          "commit": "0feb639",
          "changeRecord": "CHG-4815"
        },
        "guardId": "emergency",
        "guardName": "Declared emergency",
        "order": 2
      },
      {
        "outcome": "pass",
        "reason": "argocd-mesh does not manage destinationrules/ledger-service.yaml",
        "guardId": "self_heal",
        "guardName": "Self-healing controller ownership",
        "order": 3
      },
      {
        "outcome": "pass",
        "reason": "No closed sync window applies",
        "guardId": "sync_window",
        "guardName": "Sync window",
        "order": 4
      },
      {
        "outcome": "pass",
        "reason": "No live change to a GitOps-managed object",
        "guardId": "silent_regression",
        "guardName": "GitOps silent-regression prediction",
        "order": 5
      },
      {
        "outcome": "pass",
        "reason": "Idempotent and reversible: revert the revert; Git keeps the full history",
        "guardId": "idempotency",
        "guardName": "Idempotency and reversibility",
        "order": 6
      },
      {
        "outcome": "pass",
        "reason": "Limited to one field of DestinationRule/ledger-service",
        "facts": {
          "objects": 1
        },
        "guardId": "blast_radius",
        "guardName": "Blast radius",
        "order": 7
      },
      {
        "outcome": "hold",
        "reason": "Autonomy L2: a named human must approve this exact action and its arguments",
        "guardId": "autonomy",
        "guardName": "Autonomy level",
        "order": 8
      },
      {
        "outcome": "pass",
        "reason": "Approved by platform-demo (platform-engineer)",
        "facts": {
          "approvedBy": "platform-demo",
          "role": "platform-engineer"
        },
        "guardId": "approval",
        "guardName": "Human approval",
        "order": 9
      }
    ],
    "summary": "Approved by platform-demo (platform-engineer). Held by emergency, autonomy; the approval covers this exact action and arguments."
  }
}
```
