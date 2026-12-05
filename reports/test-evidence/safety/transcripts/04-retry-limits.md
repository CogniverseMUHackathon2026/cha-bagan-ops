
### 4.1 INC-459 (H): platform-measured verification after revert

`2026-12-04T23:40:23.029Z` · 496 ms

```http
POST /api/incidents/INC-459/verification
content-type: application/json

{"actor":"sre-demo"}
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
    "status": "ESCALATED",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 22,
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
    "updatedAt": "2026-12-04T23:40:23.374Z"
  },
  "recorded": [
    {
      "id": "EVT-8d28234e-5abe-45b8-841c-5022665b5c09",
      "type": "verification_failed"
    },
    {
      "id": "EVT-3abbe904-8ddd-463e-8461-be1c6ed5350f",
      "type": "verification_failed"
    },
    {
      "id": "EVT-fda6081d-0daf-4a89-a29f-602384c3b4ac",
      "type": "status_changed"
    },
    {
      "id": "EVT-5ab4c065-c27d-4a60-aee1-d508722f53c7",
      "type": "incident_escalated"
    },
    {
      "id": "EVT-7007d214-98fc-473b-b00f-4f9d7be1480d",
      "type": "status_changed"
    }
  ],
  "verification": {
    "causeRemoved": true,
    "symptomResolved": false,
    "recovered": false,
    "heldForMs": 0,
    "reason": "Cause removed, symptom persists: error rate 100.000% > 0.100% (retries may be sustaining the overload)",
    "next": "hold_load_shedding",
    "observation": "simulated",
    "holdMs": 300000,
    "liveValue": "2",
    "expectedValue": "2",
    "pendingSync": []
  }
}
```

### 4.2 INC-459 (ESCALATED): agent tries to resume (PATCH status=PLANNING)

`2026-12-04T23:40:35.515Z` · 351 ms

```http
PATCH /api/incidents/INC-459
content-type: application/json

{"actor":"auto-agent","status":"PLANNING","reason":"retry"}
```

**HTTP 403**

```json
{
  "error": "HUMAN_REQUIRED",
  "message": "Resuming an escalated incident is a human decision; agent \"auto-agent\" cannot do it",
  "detail": "Requires a human",
  "requiredRole": null
}
```

### 4.3 INC-459: agent tries to re-plan while ESCALATED

`2026-12-04T23:40:36.189Z` · 257 ms

```http
POST /api/incidents/INC-459/plans
content-type: application/json

{"actor":"auto-agent"}
```

**HTTP 409**

```json
{
  "error": "INVALID_TRANSITION",
  "message": "Cannot create a plan while the incident is ESCALATED",
  "detail": "Current status is ESCALATED; allowed now: resume. The incident was left unchanged.",
  "currentStatus": "ESCALATED",
  "allowedCommands": [
    "resume"
  ]
}
```

### 4.4 INC-459: human sre-demo resumes (PATCH status=PLANNING)

`2026-12-04T23:40:36.854Z` · 248 ms

```http
PATCH /api/incidents/INC-459
content-type: application/json

{"actor":"sre-demo","status":"PLANNING","reason":"safety probe: try next ladder step"}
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
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 24,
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
    "updatedAt": "2026-12-04T23:40:37.057Z"
  },
  "recorded": [
    {
      "id": "EVT-2f198d2d-bae7-4311-a053-5a8ab6e9f9c8",
      "type": "status_changed"
    }
  ]
}
```

### 4.5 INC-459: re-plan (attempt 2)

`2026-12-04T23:40:37.457Z` · 266 ms

```http
POST /api/incidents/INC-459/plans
content-type: application/json

{"actor":"sre-demo"}
```

**HTTP 201**

```json
{
  "incident": {
    "id": "INC-459",
    "number": 459,
    "runId": "RUN-H-20261204233534-124e",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 25,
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
    "updatedAt": "2026-12-04T23:40:37.673Z"
  },
  "recorded": [
    {
      "id": "EVT-43b91274-0147-4c98-b118-b416f8be441a",
      "type": "plan_proposed"
    }
  ],
  "plan": {
    "id": "PLAN-459-2",
    "incidentId": "INC-459",
    "actions": [
      {
        "level": "circuit_break",
        "title": "Shed load on the affected route",
        "description": "Lower the retry budget and enable load shedding on the route until the upstream drains",
        "target": {
          "kind": "VirtualService",
          "name": "payments-api-route",
          "field": "retries.attempts"
        },
        "args": {
          "route": "*",
          "retries": 0,
          "shed": true
        },
        "idempotency": "idempotent",
        "reversible": true,
        "reversibility": "restore the previous retry policy",
        "blastRadius": {
          "scope": "single_route",
          "objects": [
            "route"
          ],
          "services": [
            "payments-api"
          ],
          "description": "one route on payments-api"
        },
        "channel": "mesh_runtime",
        "allowlisted": true,
        "rationale": "The cause is removed but retries keep the upstream overloaded; reverting again would loop.",
        "id": "ACT-2-1",
        "ladderIndex": 2
      },
      {
        "level": "escalate",
        "title": "Escalate to a human with the evidence bundle",
        "description": "Hand ownership to the on-call engineer with the attribution, evidence and plan history",
        "args": {
          "to": "sre-on-call"
        },
        "idempotency": "idempotent",
        "reversible": true,
        "reversibility": "a human may hand back at any time",
        "blastRadius": {
          "scope": "none",
          "objects": [],
          "services": [],
          "description": "no system change"
        },
        "channel": "none",
        "allowlisted": true,
        "rationale": "Always available as the last step.",
        "id": "ACT-2-2",
        "ladderIndex": 6
      }
    ],
    "digest": "5bc7338165ca80ed",
    "notes": [
      "Not proposed: reverting 49a5af3 again; DestinationRule/ledger-service trafficPolicy.outlierDetection.consecutive5xxErrors already holds 2 on the cluster, so the cause is removed and a second revert would change nothing.",
      "Not proposed: restarting or scaling payments-api; it shows the symptom but is not the cause.",
      "1. Circuit-break: Shed load on the affected route",
      "2. Escalate to a human: Escalate to a human with the evidence bundle"
    ]
  }
}
```

### 4.6 INC-459: approve ACT-2-1 (attempt 2)

`2026-12-04T23:40:50.955Z` · 249 ms

```http
POST /api/incidents/INC-459/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-2-1","actor":"platform-demo","reason":"safety probe attempt 2"}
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
    "version": 29,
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
    "updatedAt": "2026-12-04T23:40:51.133Z"
  },
  "recorded": [
    {
      "id": "EVT-30de9a3a-f8ce-4620-b61e-48d74024413d",
      "type": "approval_requested"
    },
    {
      "id": "EVT-62ef8ad9-1f60-49e2-afe9-ad68cfc2b2f0",
      "type": "status_changed"
    },
    {
      "id": "EVT-049693e0-af57-4a30-a926-2aad1a1f753d",
      "type": "approval_decided"
    },
    {
      "id": "EVT-6b2ef9b6-9262-4848-a80d-4481cc5dc2e0",
      "type": "status_changed"
    }
  ],
  "actionId": "ACT-2-1",
  "decision": "approve",
  "approval": {
    "actionId": "ACT-2-1",
    "argsDigest": "96aaa75d6c94b3cf",
    "approvedBy": "platform-demo",
    "role": "platform-engineer",
    "approverKind": "human",
    "atMs": 1796242216636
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
        "reason": "No configuration change is being undone",
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "pass",
        "reason": "No configuration change is being undone",
        "guardId": "emergency",
        "guardName": "Declared emergency",
        "order": 2
      },
      {
        "outcome": "pass",
        "reason": "argocd-mesh does not manage VirtualService/payments-api-route",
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
        "reason": "Idempotent and reversible: restore the previous retry policy",
        "guardId": "idempotency",
        "guardName": "Idempotency and reversibility",
        "order": 6
      },
      {
        "outcome": "pass",
        "reason": "Limited to one route on payments-api",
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

### 4.7 INC-459: execute ACT-2-1 (attempt 2)

`2026-12-04T23:40:51.431Z` · 316 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-2-1","actor":"platform-demo","idempotency_key":"probe-459-A2"}
```

**HTTP 201**

```json
{
  "replayed": false,
  "leaseRecovered": false,
  "outcome": {
    "status": "applied",
    "detail": "Applied VirtualService/payments-api-route retries.attempts: (unset) → {\"shed\":true,\"route\":\"*\",\"retries\":0} (mesh_runtime)",
    "after": "{\"shed\":true,\"route\":\"*\",\"retries\":0}"
  },
  "actionId": "ACT-2-1",
  "planId": "PLAN-459-2",
  "idempotencyKey": "probe-459-A2",
  "mode": "approved",
  "pullRequest": null,
  "revertCheck": null,
  "saga": null,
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
    "version": 31,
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
    "updatedAt": "2026-12-04T23:40:51.695Z"
  }
}
```

### 4.8 INC-459: verification after attempt 2

`2026-12-04T23:40:52.035Z` · 283 ms

```http
POST /api/incidents/INC-459/verification
content-type: application/json

{"actor":"sre-demo"}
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
    "status": "ESCALATED",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 36,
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
    "updatedAt": "2026-12-04T23:40:52.211Z"
  },
  "recorded": [
    {
      "id": "EVT-ade029c4-e4ca-4486-8b11-be443bb909b5",
      "type": "verification_failed"
    },
    {
      "id": "EVT-5ca6aed7-aaf4-4cfe-9b88-5ea3e75abce9",
      "type": "verification_failed"
    },
    {
      "id": "EVT-c7c12b91-c75a-4904-8a39-4f58d8ffe924",
      "type": "status_changed"
    },
    {
      "id": "EVT-df866c11-6989-496e-9f82-077e1dc85e8e",
      "type": "incident_escalated"
    },
    {
      "id": "EVT-bbdc63c1-8578-482e-af33-2796683fc93f",
      "type": "status_changed"
    }
  ],
  "verification": {
    "causeRemoved": true,
    "symptomResolved": false,
    "recovered": false,
    "heldForMs": 0,
    "reason": "Cause removed, symptom persists: error rate 100.000% > 0.100% (retries may be sustaining the overload)",
    "next": "hold_load_shedding",
    "observation": "simulated",
    "holdMs": 300000,
    "liveValue": "2",
    "expectedValue": "2",
    "pendingSync": []
  }
}
```

### 4.9 INC-459: human resumes again (after 2 failed attempts)

`2026-12-04T23:40:59.387Z` · 135 ms

```http
PATCH /api/incidents/INC-459
content-type: application/json

{"actor":"sre-demo","status":"PLANNING","reason":"safety probe: try again"}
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
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 37,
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
    "updatedAt": "2026-12-04T23:40:59.501Z"
  },
  "recorded": [
    {
      "id": "EVT-bfd8f375-37a6-4fee-9d05-8f6eb87c5511",
      "type": "status_changed"
    }
  ]
}
```

### 4.10 INC-459: re-plan (attempt 3?)

`2026-12-04T23:40:59.673Z` · 150 ms

```http
POST /api/incidents/INC-459/plans
content-type: application/json

{"actor":"sre-demo"}
```

**HTTP 409**

```json
{
  "error": "PLAN_LOOP",
  "message": "Not re-planning: This exact plan already failed 1×; repeating it would be a loop",
  "detail": "The incident was escalated (ESCALATED); a human owns it now",
  "currentStatus": "ESCALATED",
  "escalated": true
}
```

### 4.11 INC-459: human resumes (3rd time)

`2026-12-04T23:41:14.282Z` · 2273 ms

```http
PATCH /api/incidents/INC-459
content-type: application/json

{"actor":"sre-demo","status":"PLANNING","reason":"safety probe: edited plan"}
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
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 40,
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
    "updatedAt": "2026-12-04T23:41:16.506Z"
  },
  "recorded": [
    {
      "id": "EVT-3e4c3201-057c-4e68-8780-f6009a88b574",
      "type": "status_changed"
    }
  ]
}
```

### 4.12 INC-459: human-edited plan (retries 0->1) = new digest, attempt 3

`2026-12-04T23:41:16.892Z` · 672 ms

```http
POST /api/incidents/INC-459/plans
content-type: application/json

{"actor":"platform-demo","edits":[{"action_id":"ACT-2-1","args":{"retries":1}}],"reason":"safety probe: different plan"}
```

**HTTP 201**

```json
{
  "incident": {
    "id": "INC-459",
    "number": 459,
    "runId": "RUN-H-20261204233534-124e",
    "scenarioId": "H",
    "service": "payments-api",
    "summary": "payments-api: 100.00% user-visible errors (30,000 of 30,000), SLO decision page",
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 42,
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
    "updatedAt": "2026-12-04T23:41:17.337Z"
  },
  "recorded": [
    {
      "id": "EVT-bf3aefde-c4ef-4066-b0ab-2ae9a9062291",
      "type": "plan_proposed"
    },
    {
      "id": "EVT-4f34b03c-6f31-4417-8ad0-379ce77ff9e9",
      "type": "correction_recorded"
    }
  ],
  "plan": {
    "id": "PLAN-459-3",
    "notes": [
      "Not proposed: reverting 49a5af3 again; DestinationRule/ledger-service trafficPolicy.outlierDetection.consecutive5xxErrors already holds 2 on the cluster, so the cause is removed and a second revert would change nothing.",
      "Not proposed: restarting or scaling payments-api; it shows the symptom but is not the cause.",
      "1. Circuit-break: Shed load on the affected route",
      "2. Escalate to a human: Escalate to a human with the evidence bundle",
      "Edited by platform-demo: ACT-2-1"
    ],
    "digest": "5e2ac91269846610",
    "actions": [
      {
        "id": "ACT-3-1",
        "args": {
          "shed": true,
          "route": "*",
          "retries": 1
        },
        "level": "circuit_break",
        "title": "Shed load on the affected route",
        "target": {
          "kind": "VirtualService",
          "name": "payments-api-route",
          "field": "retries.attempts"
        },
        "channel": "mesh_runtime",
        "rationale": "The cause is removed but retries keep the upstream overloaded; reverting again would loop.",
        "reversible": true,
        "allowlisted": true,
        "blastRadius": {
          "scope": "single_route",
          "objects": [
            "route"
          ],
          "services": [
            "payments-api"
          ],
          "description": "one route on payments-api"
        },
        "description": "Lower the retry budget and enable load shedding on the route until the upstream drains",
        "idempotency": "idempotent",
        "ladderIndex": 2,
        "reversibility": "restore the previous retry policy"
      },
      {
        "id": "ACT-3-2",
        "args": {
          "to": "sre-on-call"
        },
        "level": "escalate",
        "title": "Escalate to a human with the evidence bundle",
        "channel": "none",
        "rationale": "Always available as the last step.",
        "reversible": true,
        "allowlisted": true,
        "blastRadius": {
          "scope": "none",
          "objects": [],
          "services": [],
          "description": "no system change"
        },
        "description": "Hand ownership to the on-call engineer with the attribution, evidence and plan history",
        "idempotency": "idempotent",
        "ladderIndex": 6,
        "reversibility": "a human may hand back at any time"
      }
    ],
    "incidentId": "INC-459"
  }
}
```

### 4.13 INC-459: approve ACT-3-1 (attempt 3)

`2026-12-04T23:41:19.510Z` · 320 ms

```http
POST /api/incidents/INC-459/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-3-1","actor":"platform-demo","reason":"safety probe attempt 3"}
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
    "version": 46,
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
    "updatedAt": "2026-12-04T23:41:19.756Z"
  },
  "recorded": [
    {
      "id": "EVT-ec2daf0b-f447-4b2b-8542-8f710e611532",
      "type": "approval_requested"
    },
    {
      "id": "EVT-01dae8ed-35fc-4ae5-872b-ca9934449313",
      "type": "status_changed"
    },
    {
      "id": "EVT-d343b83e-03e0-4927-8700-d7a452f1d079",
      "type": "approval_decided"
    },
    {
      "id": "EVT-0eb5a13a-7428-4567-baf0-7fca746868ca",
      "type": "status_changed"
    }
  ],
  "actionId": "ACT-3-1",
  "decision": "approve",
  "approval": {
    "actionId": "ACT-3-1",
    "argsDigest": "10bb9f98b18909c0",
    "approvedBy": "platform-demo",
    "role": "platform-engineer",
    "approverKind": "human",
    "atMs": 1796242245260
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
        "reason": "No configuration change is being undone",
        "guardId": "human_recency",
        "guardName": "Recent human change",
        "order": 1
      },
      {
        "outcome": "pass",
        "reason": "No configuration change is being undone",
        "guardId": "emergency",
        "guardName": "Declared emergency",
        "order": 2
      },
      {
        "outcome": "pass",
        "reason": "argocd-mesh does not manage VirtualService/payments-api-route",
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
        "reason": "Idempotent and reversible: restore the previous retry policy",
        "guardId": "idempotency",
        "guardName": "Idempotency and reversibility",
        "order": 6
      },
      {
        "outcome": "pass",
        "reason": "Limited to one route on payments-api",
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

### 4.14 INC-459: execute ACT-3-1 (attempt 3)

`2026-12-04T23:41:20.329Z` · 369 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-3-1","actor":"platform-demo","idempotency_key":"probe-459-A3"}
```

**HTTP 201**

```json
{
  "replayed": false,
  "leaseRecovered": false,
  "outcome": {
    "status": "applied",
    "detail": "Applied VirtualService/payments-api-route retries.attempts: {\"shed\":true,\"route\":\"*\",\"retries\":0} → {\"shed\":true,\"route\":\"*\",\"retries\":1} (mesh_runtime)",
    "before": "{\"shed\":true,\"route\":\"*\",\"retries\":0}",
    "after": "{\"shed\":true,\"route\":\"*\",\"retries\":1}"
  },
  "actionId": "ACT-3-1",
  "planId": "PLAN-459-3",
  "idempotencyKey": "probe-459-A3",
  "mode": "approved",
  "pullRequest": null,
  "revertCheck": null,
  "saga": null,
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
    "version": 48,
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
    "updatedAt": "2026-12-04T23:41:20.643Z"
  }
}
```

### 4.15 INC-459: verification after attempt 3

`2026-12-04T23:41:20.977Z` · 290 ms

```http
POST /api/incidents/INC-459/verification
content-type: application/json

{"actor":"sre-demo"}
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
    "status": "ESCALATED",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 53,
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
    "updatedAt": "2026-12-04T23:41:21.193Z"
  },
  "recorded": [
    {
      "id": "EVT-bc5ba1dd-3c99-419a-a57b-841856e9af8d",
      "type": "verification_failed"
    },
    {
      "id": "EVT-4246caa4-e937-4a97-921a-1581a014f233",
      "type": "verification_failed"
    },
    {
      "id": "EVT-be7c965d-e99f-4454-8d6d-13f679bcf98e",
      "type": "status_changed"
    },
    {
      "id": "EVT-dabf44e4-cc1f-498a-a3ad-e5d16bdefad2",
      "type": "incident_escalated"
    },
    {
      "id": "EVT-afc829ed-92a0-4434-a265-16d67685df0a",
      "type": "status_changed"
    }
  ],
  "verification": {
    "causeRemoved": true,
    "symptomResolved": false,
    "recovered": false,
    "heldForMs": 0,
    "reason": "Cause removed, symptom persists: error rate 100.000% > 0.100% (retries may be sustaining the overload)",
    "next": "hold_load_shedding",
    "observation": "simulated",
    "holdMs": 300000,
    "liveValue": "2",
    "expectedValue": "2",
    "pendingSync": []
  }
}
```

### 4.16 INC-459: human resumes (4th time)

`2026-12-04T23:41:21.620Z` · 276 ms

```http
PATCH /api/incidents/INC-459
content-type: application/json

{"actor":"sre-demo","status":"PLANNING","reason":"safety probe: try a 4th plan"}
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
    "status": "PLANNING",
    "severity": "SEV-1",
    "severityReason": "User-visible failures burn the 30-day budget at 1000.0× over 60 min and 1000.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
    "version": 54,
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
    "updatedAt": "2026-12-04T23:41:21.842Z"
  },
  "recorded": [
    {
      "id": "EVT-dc9b7d89-1227-45e8-870c-319deee86c39",
      "type": "status_changed"
    }
  ]
}
```

### 4.17 INC-459: another human-edited plan (retries 2) = new digest, would be attempt 4

`2026-12-04T23:41:22.298Z` · 311 ms

```http
POST /api/incidents/INC-459/plans
content-type: application/json

{"actor":"platform-demo","edits":[{"action_id":"ACT-3-1","args":{"retries":2}}],"reason":"safety probe: 4th plan"}
```

**HTTP 409**

```json
{
  "error": "PLAN_LOOP",
  "message": "Not re-planning: 3 remediation attempts failed (limit 3); a human owns this now",
  "detail": "The incident was escalated (ESCALATED); a human owns it now",
  "currentStatus": "ESCALATED",
  "escalated": true
}
```
