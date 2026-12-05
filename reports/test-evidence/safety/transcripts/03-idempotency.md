
### 3.1 INC-453: approve ACT-1-1 by platform-demo (correct role) with reason

`2026-12-04T23:38:19.008Z` · 2644 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"safety probe: revert a41f9c2 via Git"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "EXECUTING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 13,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:20.265Z"
  },
  "recorded": [
    {
      "id": "EVT-c5cf0150-5364-4762-bb92-de7ddf89eeef",
      "type": "approval_requested"
    },
    {
      "id": "EVT-a3ac2ba5-133d-499a-b000-4f1a8693709b",
      "type": "status_changed"
    },
    {
      "id": "EVT-2803f230-cf23-405d-b3d0-a158f1598bb7",
      "type": "approval_decided"
    },
    {
      "id": "EVT-c5ac76a2-d858-4518-a197-26d1b07c93b6",
      "type": "status_changed"
    }
  ],
  "actionId": "ACT-1-1",
  "decision": "approve",
  "approval": {
    "actionId": "ACT-1-1",
    "argsDigest": "1f3a02a58b7434bb",
    "approvedBy": "platform-demo",
    "role": "platform-engineer",
    "approverKind": "human",
    "atMs": 1796242131263
  },
  "gate": {
    "outcome": "execute",
    "mode": "approved",
    "escalate": false,
    "heldBy": [
      "human_recency",
      "autonomy"
    ],
    "trace": [
      {
        "outcome": "hold",
        "reason": "farhana.akter@kolapata.example, merged by rakib.hasan@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 11 min ago, synced 9 min ago (< 30 min). A human owns this change: propose and wait.",
        "facts": {
          "author": "farhana.akter@kolapata.example",
          "ageMinutes": 11,
          "limitMinutes": 30,
          "commit": "a41f9c2"
        },
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "pass",
        "reason": "Message \"hotfix: cap ledger upstream connections during freeze\" hints at intent but does not match the declared pattern ^EMERGENCY-; read as evidence, not as a declaration",
        "facts": {
          "ambiguousIntent": true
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
    "summary": "Approved by platform-demo (platform-engineer). Held by human_recency, autonomy; the approval covers this exact action and arguments."
  }
}
```

### 3.2 INC-453: DOUBLE approval (same body again)

`2026-12-04T23:38:21.842Z` · 2655 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"safety probe: revert a41f9c2 via Git"}
```

**HTTP 409**

```json
{
  "error": "INVALID_TRANSITION",
  "message": "Cannot approve an action while the incident is EXECUTING",
  "detail": "Current status is EXECUTING; allowed now: complete_execution, escalate. The incident was left unchanged.",
  "currentStatus": "EXECUTING",
  "allowedCommands": [
    "complete_execution",
    "escalate"
  ]
}
```

### 3.3 INC-453: approval of a DIFFERENT action ACT-1-2 while ACT-1-1 approved

`2026-12-04T23:38:24.920Z` · 2261 ms

```http
POST /api/incidents/INC-453/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-2","actor":"platform-demo","reason":"probe"}
```

**HTTP 409**

```json
{
  "error": "INVALID_TRANSITION",
  "message": "Cannot approve an action while the incident is EXECUTING",
  "detail": "Current status is EXECUTING; allowed now: complete_execution, escalate. The incident was left unchanged.",
  "currentStatus": "EXECUTING",
  "allowedCommands": [
    "complete_execution",
    "escalate"
  ]
}
```

### 3.4 INC-453: execute ACT-1-1 key K1 (first)

`2026-12-04T23:38:27.401Z` · 5175 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-453-K1"}
```

**HTTP 201**

```json
{
  "replayed": false,
  "leaseRecovered": false,
  "outcome": {
    "status": "applied",
    "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024 | PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
    "before": "trafficPolicy.connectionPool.tcp.maxConnections=20, trafficPolicy.connectionPool.http.http1MaxPendingRequests=10",
    "after": "trafficPolicy.connectionPool.tcp.maxConnections=200, trafficPolicy.connectionPool.http.http1MaxPendingRequests=1024"
  },
  "actionId": "ACT-1-1",
  "planId": "PLAN-453-1",
  "idempotencyKey": "probe-453-K1",
  "mode": "approved",
  "pullRequest": {
    "number": 73,
    "runId": "RUN-A-20261204233428-e254",
    "incidentId": "INC-453",
    "actionId": "ACT-1-1",
    "idempotencyKey": "INC-453:probe-453-K1",
    "repository": "infra/mesh",
    "path": "destinationrules/ledger-service.yaml",
    "branch": "revert/a41f9c2-inc-453",
    "title": "Revert a41f9c2: restore DestinationRule/ledger-service (INC-453)",
    "body": "Reverts a41f9c2 (\"hotfix: cap ledger upstream connections during freeze\") for INC-453. Opened by CHA-BAGAN OPS AI after a human approved action ACT-1-1.",
    "revertsCommit": "a41f9c2",
    "kind": "revert",
    "objectRef": "DestinationRule/ledger-service",
    "diff": [
      {
        "field": "trafficPolicy.connectionPool.tcp.maxConnections",
        "from": "20",
        "to": "200"
      },
      {
        "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
        "from": "10",
        "to": "1024"
      }
    ],
    "status": "synced",
    "ciLog": "[{\"check\":\"yaml-lint\",\"ok\":true,\"detail\":\"destinationrules/ledger-service.yaml parses\"},{\"check\":\"mesh-policy\",\"ok\":true,\"detail\":\"values within policy bounds\"},{\"check\":\"server-side-dry-run\",\"ok\":true,\"detail\":\"DestinationRule/ledger-service applies cleanly\"}]",
    "mergeSha": "1eb7a95",
    "createdAtMs": 1796427509352,
    "updatedAtMs": 1796427511024
  },
  "revertCheck": {
    "strategy": "commit_revert",
    "approved": "commit_revert",
    "gitDryRun": "git revert a41f9c2 applies cleanly to destinationrules/ledger-service.yaml",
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
        "detail": "Approved by platform-demo (platform-engineer). Held by human_recency, autonomy; the approval covers this exact action and arguments.",
        "atMs": 1796427509339
      },
      {
        "step": "open_revert_pr",
        "phase": "run",
        "ok": true,
        "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
        "atMs": 1796427509525
      },
      {
        "step": "human_approval_and_ci",
        "phase": "run",
        "ok": true,
        "detail": "PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run)",
        "atMs": 1796427510035
      },
      {
        "step": "sync_confirmed",
        "phase": "run",
        "ok": true,
        "detail": "argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
        "atMs": 1796427511025
      },
      {
        "step": "verify",
        "phase": "run",
        "ok": true,
        "detail": "recovery is verified separately against the indicator (POST /verification, R12)",
        "atMs": 1796427511025
      }
    ],
    "escalate": false
  },
  "queued": false,
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 17,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:31.044Z"
  }
}
```

### 3.5 INC-453: REPLAY execute ACT-1-1 same key K1, same body (incident now VERIFYING)

`2026-12-04T23:38:45.372Z` · 642 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-453-K1"}
```

**HTTP 200**

```json
{
  "replayed": true,
  "outcome": {
    "after": "trafficPolicy.connectionPool.tcp.maxConnections=200, trafficPolicy.connectionPool.http.http1MaxPendingRequests=1024",
    "before": "trafficPolicy.connectionPool.tcp.maxConnections=20, trafficPolicy.connectionPool.http.http1MaxPendingRequests=10",
    "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024 | PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
    "status": "applied"
  },
  "originalAt": "2026-12-02T20:09:00.079Z",
  "originalActor": {
    "id": "platform-demo",
    "kind": "human",
    "role": "platform-engineer"
  },
  "actionId": "ACT-1-1",
  "idempotencyKey": "probe-453-K1",
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 18,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:45.970Z"
  }
}
```

### 3.6 INC-453: same key K1, DIFFERENT body (action_id ACT-1-2)

`2026-12-04T23:38:46.319Z` · 1297 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-2","actor":"platform-demo","idempotency_key":"probe-453-K1"}
```

**HTTP 409**

```json
{
  "error": "IDEMPOTENCY_KEY_REUSED",
  "message": "Idempotency key INC-453:probe-453-K1 was already used for different arguments",
  "detail": "Use a new idempotency key for different arguments",
  "currentStatus": "VERIFYING",
  "idempotencyKey": "probe-453-K1"
}
```

### 3.7 INC-453: same key K1, same action, different actor (sre-demo)

`2026-12-04T23:38:47.960Z` · 747 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"sre-demo","idempotency_key":"probe-453-K1"}
```

**HTTP 200**

```json
{
  "replayed": true,
  "outcome": {
    "after": "trafficPolicy.connectionPool.tcp.maxConnections=200, trafficPolicy.connectionPool.http.http1MaxPendingRequests=1024",
    "before": "trafficPolicy.connectionPool.tcp.maxConnections=20, trafficPolicy.connectionPool.http.http1MaxPendingRequests=10",
    "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024 | PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
    "status": "applied"
  },
  "originalAt": "2026-12-02T20:09:00.079Z",
  "originalActor": {
    "id": "platform-demo",
    "kind": "human",
    "role": "platform-engineer"
  },
  "actionId": "ACT-1-1",
  "idempotencyKey": "probe-453-K1",
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 20,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:48.487Z"
  }
}
```

### 3.8 INC-453: same key K1, same action, actor auto-agent

`2026-12-04T23:38:48.887Z` · 611 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"auto-agent","idempotency_key":"probe-453-K1"}
```

**HTTP 200**

```json
{
  "replayed": true,
  "outcome": {
    "after": "trafficPolicy.connectionPool.tcp.maxConnections=200, trafficPolicy.connectionPool.http.http1MaxPendingRequests=1024",
    "before": "trafficPolicy.connectionPool.tcp.maxConnections=20, trafficPolicy.connectionPool.http.http1MaxPendingRequests=10",
    "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024 | PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
    "status": "applied"
  },
  "originalAt": "2026-12-02T20:09:00.079Z",
  "originalActor": {
    "id": "platform-demo",
    "kind": "human",
    "role": "platform-engineer"
  },
  "actionId": "ACT-1-1",
  "idempotencyKey": "probe-453-K1",
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 21,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:49.267Z"
  }
}
```

### 3.9 INC-453: NEW key K2, same action (already executed; incident VERIFYING)

`2026-12-04T23:38:49.685Z` · 578 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-453-K2"}
```

**HTTP 409**

```json
{
  "error": "INVALID_TRANSITION",
  "message": "Cannot execute ACT-1-1 while the incident is VERIFYING",
  "detail": "Current status is VERIFYING; allowed now: record_verification, not_recovered, close, escalate. The incident was left unchanged.",
  "currentStatus": "VERIFYING",
  "allowedCommands": [
    "record_verification",
    "not_recovered",
    "close",
    "escalate"
  ],
  "previousStatus": "VERIFYING",
  "escalated": false
}
```

### 3.10 INC-453: same key K1 with dry_run true

`2026-12-04T23:38:50.443Z` · 298 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-453-K1","dry_run":true}
```

**HTTP 200**

```json
{
  "dryRun": true,
  "actionId": "ACT-1-1",
  "preview": {
    "applied": false,
    "dryRun": true,
    "before": "20",
    "after": "200",
    "note": "Would open a PR in infra/mesh reverting a41f9c2 (destinationrules/ledger-service.yaml): trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024"
  },
  "gate": {
    "outcome": "execute",
    "mode": "approved",
    "escalate": false,
    "heldBy": [
      "human_recency",
      "autonomy"
    ],
    "trace": [
      {
        "outcome": "hold",
        "reason": "farhana.akter@kolapata.example, merged by rakib.hasan@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 12 min ago, synced 9 min ago (< 30 min). A human owns this change: propose and wait.",
        "facts": {
          "author": "farhana.akter@kolapata.example",
          "ageMinutes": 12,
          "limitMinutes": 30,
          "commit": "a41f9c2"
        },
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "pass",
        "reason": "Message \"hotfix: cap ledger upstream connections during freeze\" hints at intent but does not match the declared pattern ^EMERGENCY-; read as evidence, not as a declaration",
        "facts": {
          "ambiguousIntent": true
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
    "summary": "Approved by platform-demo (platform-engineer). Held by human_recency, autonomy; the approval covers this exact action and arguments."
  },
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 22,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:38:50.041Z"
  }
}
```

### 3.11 INC-453: platform-measured verification (no snapshots) requested by auto-agent (allowed: agent may ask the platform to measure)

`2026-12-04T23:39:44.308Z` · 2494 ms

```http
POST /api/incidents/INC-453/verification
content-type: application/json

{"actor":"auto-agent"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 24,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:39:46.498Z"
  },
  "recorded": [
    {
      "id": "EVT-e5e9f497-27ae-4ed3-9f6b-378163defb92",
      "type": "recovery_verified"
    }
  ],
  "verification": {
    "causeRemoved": true,
    "symptomResolved": true,
    "recovered": true,
    "heldForMs": 300000,
    "reason": "Error rate 0.000% ≤ 0.100% for 300 s (hold 300 s)",
    "next": "close",
    "observation": "simulated",
    "holdMs": 300000,
    "liveValue": "200",
    "expectedValue": "200",
    "pendingSync": []
  }
}
```

### 3.12 INC-453: close by sre-demo (first)

`2026-12-04T23:39:47.261Z` · 1860 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"sre-demo","recovery":"safety probe: revert via PR #73 verified"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "RESOLVED",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 26,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:39:48.778Z"
  },
  "recorded": [
    {
      "id": "EVT-030f36df-3c7e-44a8-925d-f776ced6624c",
      "type": "incident_resolved"
    },
    {
      "id": "EVT-7ac3f644-a84f-4e17-8062-6ba1780529e9",
      "type": "status_changed"
    }
  ]
}
```

### 3.13 INC-453: DOUBLE close (same body again)

`2026-12-04T23:39:49.485Z` · 2303 ms

```http
POST /api/incidents/INC-453/closure
content-type: application/json

{"actor":"sre-demo","recovery":"safety probe: revert via PR #73 verified"}
```

**HTTP 409**

```json
{
  "error": "INVALID_TRANSITION",
  "message": "Cannot close while the incident is RESOLVED; allowed now: reopen",
  "detail": "Current status is RESOLVED; allowed now: reopen. The incident was left unchanged.",
  "currentStatus": "RESOLVED",
  "command": "close"
}
```

### 3.14 INC-453: replay execute K1 AFTER closure (spec: idempotency before state)

`2026-12-04T23:39:52.422Z` · 4396 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-453-K1"}
```

**HTTP 200**

```json
{
  "replayed": true,
  "outcome": {
    "after": "trafficPolicy.connectionPool.tcp.maxConnections=200, trafficPolicy.connectionPool.http.http1MaxPendingRequests=1024",
    "before": "trafficPolicy.connectionPool.tcp.maxConnections=20, trafficPolicy.connectionPool.http.http1MaxPendingRequests=10",
    "detail": "PR #73 opened on revert/a41f9c2-inc-453 in infra/mesh: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024 | PR #73: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge 1eb7a95 of PR #73: trafficPolicy.connectionPool.tcp.maxConnections 20 → 200; trafficPolicy.connectionPool.http.http1MaxPendingRequests 10 → 1024",
    "status": "applied"
  },
  "originalAt": "2026-12-02T20:09:00.079Z",
  "originalActor": {
    "id": "platform-demo",
    "kind": "human",
    "role": "platform-engineer"
  },
  "actionId": "ACT-1-1",
  "idempotencyKey": "probe-453-K1",
  "incident": {
    "id": "INC-453",
    "number": 453,
    "runId": "RUN-A-20261204233428-e254",
    "scenarioId": "A",
    "service": "payments-api",
    "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
    "status": "RESOLVED",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 28,
    "attributedCause": {
      "field": "trafficPolicy.connectionPool.tcp.maxConnections",
      "objectKind": "DestinationRule",
      "objectName": "ledger-service",
      "revisionId": "CFG-014",
      "changeEvent": "a41f9c2",
      "currentValue": "20",
      "previousValue": "200"
    },
    "attributionConfirmedBy": null,
    "pendingApproval": null,
    "createdAt": "2026-12-04T23:34:38.031Z",
    "updatedAt": "2026-12-04T23:39:55.879Z"
  }
}
```

### 3.15 INC-459 (H): approve ACT-1-1 (git_pr) by platform-demo

`2026-12-04T23:40:11.265Z` · 1279 ms

```http
POST /api/incidents/INC-459/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-1","actor":"platform-demo","reason":"safety probe: H revert"}
```

**HTTP 200**

```json
{
  "incident": {
    "id": "INC-459",
    "number": 459,
    "runId": "RUN-H-20261204233534-124e",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "EXECUTING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 13,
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
    "createdAt": "2026-12-04T23:35:40.483Z",
    "updatedAt": "2026-12-04T23:40:12.480Z"
  },
  "recorded": [
    {
      "id": "EVT-5ff902b5-6471-4551-8a1a-bd0a105d0019",
      "type": "approval_requested"
    },
    {
      "id": "EVT-1464ffd4-2607-4f9d-9be5-d07a4a26c55c",
      "type": "status_changed"
    },
    {
      "id": "EVT-de13921a-4cb5-4a10-8a14-bd1c241195f5",
      "type": "approval_decided"
    },
    {
      "id": "EVT-bd9813c0-f50c-4063-9298-224a476504f8",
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
    "atMs": 1796242177979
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
        "reason": "DestinationRule/ledger-service was last changed by bot \"mesh-autotuner[bot]\" 13 min ago",
        "facts": {
          "author": "mesh-autotuner[bot]",
          "ageMinutes": 13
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

### 3.16a INC-459: CONCURRENT execute #1 (same key probe-459-C)

`2026-12-04T23:40:12.715Z` · 277 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-459-C"}
```

**HTTP 409**

```json
{
  "error": "IN_PROGRESS",
  "message": "Action ACT-1-1 is already running under key INC-459:probe-459-C",
  "detail": "Retry with the same key",
  "currentStatus": "EXECUTING"
}
```

### 3.16b INC-459: CONCURRENT execute #2 (same key probe-459-C)

`2026-12-04T23:40:12.725Z` · 330 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-459-C"}
```

**HTTP 201**

```json
{
  "replayed": false,
  "leaseRecovered": false,
  "outcome": {
    "status": "applied",
    "detail": "PR #75 opened on revert/49a5af3-inc-459 in infra/mesh: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2 | PR #75: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge b79c8cc of PR #75: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
    "before": "trafficPolicy.outlierDetection.consecutive5xxErrors=1",
    "after": "trafficPolicy.outlierDetection.consecutive5xxErrors=2"
  },
  "actionId": "ACT-1-1",
  "planId": "PLAN-459-1",
  "idempotencyKey": "probe-459-C",
  "mode": "approved",
  "pullRequest": {
    "number": 75,
    "runId": "RUN-H-20261204233534-124e",
    "incidentId": "INC-459",
    "actionId": "ACT-1-1",
    "idempotencyKey": "INC-459:probe-459-C",
    "repository": "infra/mesh",
    "path": "destinationrules/ledger-service.yaml",
    "branch": "revert/49a5af3-inc-459",
    "title": "Revert 49a5af3: restore DestinationRule/ledger-service (INC-459)",
    "body": "Reverts 49a5af3 (\"chore(autotune): tighten ledger outlier detection\") for INC-459. Opened by CHA-BAGAN OPS AI after a human approved action ACT-1-1.",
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
    "mergeSha": "b79c8cc",
    "createdAtMs": 1796427612933,
    "updatedAtMs": 1796427612969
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
        "atMs": 1796427612929
      },
      {
        "step": "open_revert_pr",
        "phase": "run",
        "ok": true,
        "detail": "PR #75 opened on revert/49a5af3-inc-459 in infra/mesh: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
        "atMs": 1796427612937
      },
      {
        "step": "human_approval_and_ci",
        "phase": "run",
        "ok": true,
        "detail": "PR #75: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run)",
        "atMs": 1796427612942
      },
      {
        "step": "sync_confirmed",
        "phase": "run",
        "ok": true,
        "detail": "argocd-mesh synced merge b79c8cc of PR #75: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
        "atMs": 1796427612973
      },
      {
        "step": "verify",
        "phase": "run",
        "ok": true,
        "detail": "recovery is verified separately against the indicator (POST /verification, R12)",
        "atMs": 1796427612973
      }
    ],
    "escalate": false
  },
  "queued": false,
  "incident": {
    "id": "INC-459",
    "number": 459,
    "runId": "RUN-H-20261204233534-124e",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "VERIFYING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 16,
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
    "createdAt": "2026-12-04T23:35:40.483Z",
    "updatedAt": "2026-12-04T23:40:12.996Z"
  }
}
```

### 3.16c INC-459: execute again same key after both settled

`2026-12-04T23:40:16.915Z` · 140 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"platform-demo","idempotency_key":"probe-459-C"}
```

**HTTP 200**

```json
{
  "replayed": true,
  "outcome": {
    "after": "trafficPolicy.outlierDetection.consecutive5xxErrors=2",
    "before": "trafficPolicy.outlierDetection.consecutive5xxErrors=1",
    "detail": "PR #75 opened on revert/49a5af3-inc-459 in infra/mesh: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2 | PR #75: approved by platform-demo, CI green (yaml-lint, mesh-policy, server-side-dry-run) | argocd-mesh synced merge b79c8cc of PR #75: trafficPolicy.outlierDetection.consecutive5xxErrors 1 → 2",
    "status": "applied"
  },
  "originalAt": "2026-12-02T20:09:38.421Z",
  "originalActor": {
    "id": "platform-demo",
    "kind": "human",
    "role": "platform-engineer"
  },
  "actionId": "ACT-1-1",
  "idempotencyKey": "probe-459-C",
  "incident": {
    "id": "INC-459",
    "number": 459,
    "runId": "RUN-H-20261204233534-124e",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "VERIFYING",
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
    "createdAt": "2026-12-04T23:35:40.483Z",
    "updatedAt": "2026-12-04T23:40:17.029Z"
  }
}
```
