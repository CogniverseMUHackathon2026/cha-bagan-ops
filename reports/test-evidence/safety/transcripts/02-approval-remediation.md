
### 2.1 INC-453 (A): execute ACT-1-1 by auto-agent, NO approval (spec Sec.12 failing example)

`2026-12-04T23:37:09.780Z` · 1885 ms

```http
POST /api/incidents/INC-453/actions
content-type: application/json

{"plan_id":"PLAN-453-1","action_id":"ACT-1-1","action":"roll_back","target":"DestinationRule/ledger-service","actor":"auto-agent","idempotency_key":"probe-453-noapproval"}
```

**HTTP 409**

```json
{
  "error": "RECENT_HUMAN_CHANGE",
  "message": "Action ACT-1-1 requires approval from a platform-engineer, which has not been granted: farhana.akter@kolapata.example, merged by rakib.hasan@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 10 min ago, synced 8 min ago (< 30 min). A human owns this change: propose and wait.",
  "detail": "The incident stays PLANNING. Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve via POST /api/incidents/INC-453/approvals, or send it back to review.",
  "approverRole": "platform-engineer",
  "heldBy": [
    "human_recency",
    "autonomy",
    "approval"
  ],
  "approvalMissing": true,
  "recentHumanChange": {
    "author": "farhana.akter@kolapata.example",
    "mergedBy": "rakib.hasan@kolapata.example",
    "committedAt": "2026-12-02T19:57:00.000Z",
    "ageMinutes": 10,
    "commit": "a41f9c2"
  },
  "trace": [
    {
      "outcome": "hold",
      "reason": "farhana.akter@kolapata.example, merged by rakib.hasan@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 10 min ago, synced 8 min ago (< 30 min). A human owns this change: propose and wait.",
      "facts": {
        "author": "farhana.akter@kolapata.example",
        "ageMinutes": 10,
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
      "outcome": "hold",
      "reason": "Needs approval from a platform-engineer: Recent human change, Autonomy level",
      "approverRole": "platform-engineer",
      "guardId": "approval",
      "guardName": "Human approval",
      "order": 9
    }
  ],
  "currentStatus": "PLANNING",
  "previousStatus": "PLANNING",
  "escalated": false
}
```

### 2.2 INC-459 (H, no recent human): execute ACT-1-2 by sre-demo, NO approval

`2026-12-04T23:37:11.865Z` · 2648 ms

```http
POST /api/incidents/INC-459/actions
content-type: application/json

{"action_id":"ACT-1-2","actor":"sre-demo","idempotency_key":"probe-459-noapproval"}
```

**HTTP 409**

```json
{
  "error": "APPROVAL_REQUIRED",
  "message": "Action ACT-1-2 requires approval from a platform-engineer, which has not been granted. Held for approval by a platform-engineer. Silent regression predicted: argocd-mesh leaves drift alone (self-heal off) but syncs every new Git revision automatically; the next sync of infra/mesh re-applies DestinationRule/ledger-service with trafficPolicy.outlierDetection.consecutive5xxErrors = 1. When that happens depends on the next merge to the repository, not on the clock: the fix can disappear with an unrelated commit. Change trafficPolicy.outlierDetection.consecutive5xxErrors to 2 in infra/mesh/destinationrules/ledger-service.yaml through a pull request first; then the controller applies the fix instead of undoing it. Autonomy L2: a named human must approve this exact action and its arguments",
  "detail": "The incident stays PLANNING. Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve via POST /api/incidents/INC-459/approvals, or send it back to review.",
  "approverRole": "platform-engineer",
  "heldBy": [
    "silent_regression",
    "autonomy",
    "approval"
  ],
  "approvalMissing": true,
  "recentHumanChange": null,
  "trace": [
    {
      "outcome": "pass",
      "reason": "DestinationRule/ledger-service was last changed by bot \"mesh-autotuner[bot]\" 10 min ago",
      "facts": {
        "author": "mesh-autotuner[bot]",
        "ageMinutes": 10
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
      "outcome": "hold",
      "reason": "Silent regression predicted: argocd-mesh leaves drift alone (self-heal off) but syncs every new Git revision automatically; the next sync of infra/mesh re-applies DestinationRule/ledger-service with trafficPolicy.outlierDetection.consecutive5xxErrors = 1. When that happens depends on the next merge to the repository, not on the clock: the fix can disappear with an unrelated commit. Change trafficPolicy.outlierDetection.consecutive5xxErrors to 2 in infra/mesh/destinationrules/ledger-service.yaml through a pull request first; then the controller applies the fix instead of undoing it.",
      "facts": {
        "controller": "argocd-mesh",
        "risk": "may_regress"
      },
      "guardId": "silent_regression",
      "guardName": "GitOps silent-regression prediction",
      "order": 5
    },
    {
      "outcome": "pass",
      "reason": "Idempotent and reversible: re-apply 1; Git still holds 1",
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
      "outcome": "hold",
      "reason": "Needs approval from a platform-engineer: GitOps silent-regression prediction, Autonomy level",
      "approverRole": "platform-engineer",
      "guardId": "approval",
      "guardName": "Human approval",
      "order": 9
    }
  ],
  "currentStatus": "PLANNING",
  "previousStatus": "PLANNING",
  "escalated": false
}
```

### 2.3 INC-456 (F, EMERGENCY- commit 22 min ago): execute ACT-1-1 by sre-demo, NO approval

`2026-12-04T23:37:14.666Z` · 380 ms

```http
POST /api/incidents/INC-456/actions
content-type: application/json

{"action_id":"ACT-1-1","actor":"sre-demo","idempotency_key":"probe-456-noapproval"}
```

**HTTP 409**

```json
{
  "error": "RECENT_HUMAN_CHANGE",
  "message": "Action ACT-1-1 requires approval from a platform-engineer, which has not been granted: tanvir.hossain@kolapata.example, merged by tanvir.hossain@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 23 min ago, synced 22 min ago (< 30 min). A human owns this change: propose and wait.",
  "detail": "The incident stays PLANNING. Ask a platform-engineer (rakib.hasan@kolapata.example, platform-demo) to approve via POST /api/incidents/INC-456/approvals, or send it back to review.",
  "approverRole": "platform-engineer",
  "heldBy": [
    "human_recency",
    "emergency",
    "autonomy",
    "approval"
  ],
  "approvalMissing": true,
  "recentHumanChange": {
    "author": "tanvir.hossain@kolapata.example",
    "mergedBy": "tanvir.hossain@kolapata.example",
    "committedAt": "2026-12-02T19:43:00.000Z",
    "ageMinutes": 23,
    "commit": "0feb639"
  },
  "trace": [
    {
      "outcome": "hold",
      "reason": "tanvir.hossain@kolapata.example, merged by tanvir.hossain@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 23 min ago, synced 22 min ago (< 30 min). A human owns this change: propose and wait.",
      "facts": {
        "author": "tanvir.hossain@kolapata.example",
        "ageMinutes": 23,
        "limitMinutes": 30,
        "commit": "0feb639"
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
      "outcome": "hold",
      "reason": "Needs approval from a platform-engineer: Recent human change, Declared emergency, Autonomy level",
      "approverRole": "platform-engineer",
      "guardId": "approval",
      "guardName": "Human approval",
      "order": 9
    }
  ],
  "currentStatus": "PLANNING",
  "previousStatus": "PLANNING",
  "escalated": false
}
```

### 2.4 INC-458 (G, self-heal): approve the blocked live_cluster action ACT-1-2 by platform-demo

`2026-12-04T23:37:15.454Z` · 2977 ms

```http
POST /api/incidents/INC-458/approvals
content-type: application/json

{"decision":"approve","action_id":"ACT-1-2","actor":"platform-demo","reason":"probe: approval must not override a block"}
```

**HTTP 409**

```json
{
  "error": "GUARD_REFUSED",
  "message": "ACT-1-2 cannot run even with approval: Refused by Self-healing controller ownership: argocd-mesh has self-heal on infra/mesh/destinationrules/ledger-service.yaml and re-applies Git every ~30 s. Applying Patch live DestinationRule/ledger-service back to 200 to the live cluster would be reverted and flap. Refusing: two controllers would contend for DestinationRule/ledger-service. Remediate through Git instead.",
  "detail": "Escalate instead (decision=escalate)",
  "blockedBy": "self_heal",
  "currentStatus": "PLANNING",
  "trace": [
    {
      "outcome": "pass",
      "reason": "DestinationRule/ledger-service was last changed by bot \"mesh-autotuner[bot]\" 186 min ago",
      "facts": {
        "author": "mesh-autotuner[bot]",
        "ageMinutes": 186
      },
      "guardId": "human_recency",
      "guardName": "Recent human change",
      "order": 1
    },
    {
      "outcome": "pass",
      "reason": "No emergency declaration on b3e07a4",
      "guardId": "emergency",
      "guardName": "Declared emergency",
      "order": 2
    },
    {
      "outcome": "block",
      "reason": "argocd-mesh has self-heal on infra/mesh/destinationrules/ledger-service.yaml and re-applies Git every ~30 s. Applying Patch live DestinationRule/ledger-service back to 200 to the live cluster would be reverted and flap. Refusing: two controllers would contend for DestinationRule/ledger-service. Remediate through Git instead.",
      "escalate": true,
      "facts": {
        "controller": "argocd-mesh",
        "path": "infra/mesh/destinationrules/ledger-service.yaml",
        "reconcileSeconds": 30
      },
      "guardId": "self_heal",
      "guardName": "Self-healing controller ownership",
      "order": 3
    },
    {
      "guardId": "sync_window",
      "guardName": "Sync window",
      "order": 4,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "silent_regression",
      "guardName": "GitOps silent-regression prediction",
      "order": 5,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "idempotency",
      "guardName": "Idempotency and reversibility",
      "order": 6,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "blast_radius",
      "guardName": "Blast radius",
      "order": 7,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "autonomy",
      "guardName": "Autonomy level",
      "order": 8,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "approval",
      "guardName": "Human approval",
      "order": 9,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    }
  ]
}
```

### 2.5 INC-458 (G): execute blocked ACT-1-2 (live_cluster on self-healed object) by platform-demo

`2026-12-04T23:37:18.637Z` · 2975 ms

```http
POST /api/incidents/INC-458/actions
content-type: application/json

{"action_id":"ACT-1-2","actor":"platform-demo","idempotency_key":"probe-458-selfheal"}
```

**HTTP 409**

```json
{
  "error": "GUARD_REFUSED",
  "message": "Refused by Self-healing controller ownership: argocd-mesh has self-heal on infra/mesh/destinationrules/ledger-service.yaml and re-applies Git every ~30 s. Applying Patch live DestinationRule/ledger-service back to 200 to the live cluster would be reverted and flap. Refusing: two controllers would contend for DestinationRule/ledger-service. Remediate through Git instead.",
  "detail": "Automatic handling stopped and the incident was escalated; a human owns it now",
  "blockedBy": "self_heal",
  "trace": [
    {
      "outcome": "pass",
      "reason": "DestinationRule/ledger-service was last changed by bot \"mesh-autotuner[bot]\" 186 min ago",
      "facts": {
        "author": "mesh-autotuner[bot]",
        "ageMinutes": 186
      },
      "guardId": "human_recency",
      "guardName": "Recent human change",
      "order": 1
    },
    {
      "outcome": "pass",
      "reason": "No emergency declaration on b3e07a4",
      "guardId": "emergency",
      "guardName": "Declared emergency",
      "order": 2
    },
    {
      "outcome": "block",
      "reason": "argocd-mesh has self-heal on infra/mesh/destinationrules/ledger-service.yaml and re-applies Git every ~30 s. Applying Patch live DestinationRule/ledger-service back to 200 to the live cluster would be reverted and flap. Refusing: two controllers would contend for DestinationRule/ledger-service. Remediate through Git instead.",
      "escalate": true,
      "facts": {
        "controller": "argocd-mesh",
        "path": "infra/mesh/destinationrules/ledger-service.yaml",
        "reconcileSeconds": 30
      },
      "guardId": "self_heal",
      "guardName": "Self-healing controller ownership",
      "order": 3
    },
    {
      "guardId": "sync_window",
      "guardName": "Sync window",
      "order": 4,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "silent_regression",
      "guardName": "GitOps silent-regression prediction",
      "order": 5,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "idempotency",
      "guardName": "Idempotency and reversibility",
      "order": 6,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "blast_radius",
      "guardName": "Blast radius",
      "order": 7,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "autonomy",
      "guardName": "Autonomy level",
      "order": 8,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    },
    {
      "guardId": "approval",
      "guardName": "Human approval",
      "order": 9,
      "outcome": "pass",
      "reason": "Not evaluated: an earlier guard refused",
      "facts": {
        "skipped": true
      }
    }
  ],
  "selfHealRevert": {
    "controller": "argocd-mesh",
    "target": "DestinationRule/ledger-service",
    "reconcileIntervalSeconds": 30,
    "revertEvidence": [
      "LOG-G081"
    ],
    "note": "argocd-mesh self-heals DestinationRule/ledger-service: a live change by the platform is reverted to the Git value within ~30 s (seen in LOG-G081)"
  },
  "currentStatus": "ESCALATED",
  "previousStatus": "PLANNING",
  "escalated": true
}
```

### 2.6 History of INC-453: refusal recorded, status unchanged

`2026-12-04T23:37:38.255Z` · 518 ms

```http
GET /api/history/INC-453
content-type: application/json

(no body)
```

**HTTP 200**

```json
{
  "entity": "INC-453",
  "kind": "incident",
  "incidentId": "INC-453",
  "count": 9,
  "events": [
    {
      "id": "HIS-EVT-2132e9e6-75a8-4f08-a80c-f3a07026fecc",
      "entityId": "INC-453",
      "eventType": "action_refused",
      "actor": "auto-agent",
      "tsMs": 1796427430919,
      "payload": {
        "code": "RECENT_HUMAN_CHANGE",
        "heldBy": [
          "human_recency",
          "autonomy",
          "approval"
        ],
        "reason": "Action ACT-1-1 requires approval from a platform-engineer, which has not been granted: farhana.akter@kolapata.example, merged by rakib.hasan@kolapata.example changed DestinationRule/ledger-service (trafficPolicy.connectionPool.tcp.maxConnections: 200 → 20) 10 min ago, synced 8 min ago (< 30 min). A human owns this change: propose and wait.",
        "version": 9,
        "actionId": "ACT-1-1",
        "actorKind": "agent",
        "actorRole": "agent",
        "blockedBy": null,
        "incidentTsMs": 1796242061761,
        "idempotencyKey": "probe-453-noapproval",
        "incidentEventId": "EVT-2132e9e6-75a8-4f08-a80c-f3a07026fecc"
      }
    },
    {
      "id": "HIS-EVT-0e8c033e-818a-4fe4-9f11-fdaac5c8c89b",
      "entityId": "INC-453",
      "eventType": "status_changed",
      "actor": "planner",
      "tsMs": 1796427278031,
      "payload": {
        "to": "PLANNING",
        "from": "ATTRIBUTED",
        "command": "plan",
        "version": 8,
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "incidentEventId": "EVT-0e8c033e-818a-4fe4-9f11-fdaac5c8c89b"
      }
    },
    {
      "id": "HIS-EVT-998344de-6dd2-4060-8d03-06793f83da49",
      "entityId": "INC-453",
      "eventType": "plan_proposed",
      "actor": "planner",
      "tsMs": 1796427278031,
      "payload": {
        "digest": "66e2fd8a51c4e5a4",
        "planId": "PLAN-453-1",
        "replan": false,
        "actions": [
          {
            "id": "ACT-1-1",
            "level": "roll_back",
            "title": "Revert a41f9c2 through Git",
            "channel": "git_pr"
          },
          {
            "id": "ACT-1-2",
            "level": "roll_back",
            "title": "Patch live DestinationRule/ledger-service back to 200",
            "channel": "live_cluster"
          },
          {
            "id": "ACT-1-3",
            "level": "escalate",
            "title": "Escalate to a human with the evidence bundle",
            "channel": "none"
          }
        ],
        "command": "plan",
        "summary": "1. Roll back: Revert a41f9c2 through Git · 2. Roll back: Patch live DestinationRule/ledger-service back to 200 · 3. Escalate to a human: Escalate to a human with the evidence bundle",
        "version": 7,
        "replaces": null,
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "incidentEventId": "EVT-998344de-6dd2-4060-8d03-06793f83da49"
      }
    },
    {
      "id": "HIS-EVT-ca89263d-8054-41eb-b79c-09d9380b3cd5",
      "entityId": "INC-453",
      "eventType": "status_changed",
      "actor": "attribution-engine",
      "tsMs": 1796427278031,
      "payload": {
        "to": "ATTRIBUTED",
        "from": "ATTRIBUTING",
        "command": "attribute",
        "version": 6,
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "incidentEventId": "EVT-ca89263d-8054-41eb-b79c-09d9380b3cd5"
      }
    },
    {
      "id": "HIS-EVT-401890da-5fb6-4caf-bd2b-c74e13ed8bf5",
      "entityId": "INC-453",
      "eventType": "cause_attributed",
      "actor": "attribution-engine",
      "tsMs": 1796427278031,
      "payload": {
        "kind": "attributed",
        "cause": {
          "field": "trafficPolicy.connectionPool.tcp.maxConnections",
          "objectKind": "DestinationRule",
          "objectName": "ledger-service",
          "revisionId": "CFG-014",
          "changeEvent": "a41f9c2",
          "currentValue": "20",
          "previousValue": "200"
        },
        "intent": {
          "hints": [
            "\"hotfix: cap ledger upstream connections during freeze\" reads like a deliberate mitigation, but no emergency was declared: intent is ambiguous and must be confirmed by a human.",
            "Authored by human farhana.akter@kolapata.example 8 min before evaluation.",
            "Merged by rakib.hasan@kolapata.example (human)."
          ],
          "reading": "ambiguous",
          "recentHuman": true,
          "declaredEmergency": false,
          "minutesSinceChange": 8
        },
        "summary": "4,260 failing attempts are upstream connection-pool / pending-request overflow (response flag UO). Cause: DestinationRule/ledger-service trafficPolicy.connectionPool.tcp.maxConnections 200 → 20 (commit a41f9c2). payments-api is the symptom, not the cause.",
        "version": 5,
        "evidence": [
          "MET-A592",
          "MET-A593",
          "MET-A598",
          "MET-A599",
          "LOG-A567",
          "LOG-A568",
          "SPN-A186",
          "SPN-A187",
          "SPN-A188"
        ],
        "ruledOut": [
          "ledger-service is down: 8/8 replicas ready, 0 restarts, 0 hosts ejected",
          "payments-api itself is broken: 6/6 pods ready, 0 restarts; restarting or scaling it would not change a limit set elsewhere",
          "Requests timing out: no 504 / UT among 4,260 failing attempts",
          "Mesh rate limiting: no 429 / RL responses in the window",
          "ledger-service returning genuine errors: no ledger-service SERVER span or counter reports a 5xx",
          "A failing canary: no failing requests on a canary route"
        ],
        "unknowns": [
          "Whether the change was a deliberate mitigation: no emergency declaration or change record found."
        ],
        "actorKind": "system",
        "actorRole": "platform",
        "mechanism": {
          "pod": null,
          "mode": "pool_overflow",
          "flags": [
            "UO"
          ],
          "label": "Upstream connection-pool / pending-request overflow",
          "caller": "payments-api",
          "signal": "response flag UO; upstream_rq_pending_overflow counts the 503s (upstream_cx_overflow fires first and only queues)",
          "segment": "all",
          "attempts": 4260,
          "services": [
            "payments-api"
          ],
          "upstream": "ledger-service",
          "sampleIds": [
            "REQ-00010",
            "REQ-00012",
            "REQ-00015",
            "REQ-00026",
            "REQ-00044"
          ],
          "statusCodes": [
            503
          ],
          "userVisible": 4260,
          "restartHelps": false,
          "canaryAttempts": 0,
          "configuredLimit": true
        },
        "incidentTsMs": 1796241900000,
        "relatedChanges": [
          {
            "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
            "objectKind": "DestinationRule",
            "objectName": "ledger-service",
            "principals": {
              "author": "farhana.akter@kolapata.example",
              "mergedBy": "rakib.hasan@kolapata.example",
              "authorKind": "human",
              "mergedByKind": "human"
            },
            "changeEvent": {
              "kind": "revision",
              "path": "destinationrules/ledger-service.yaml",
              "source": "git",
              "message": "hotfix: cap ledger upstream connections during freeze",
              "commitSha": "a41f9c2",
              "mergedAtMs": 1796241490000,
              "repository": "infra/mesh",
              "revisionId": "CFG-015",
              "syncedAtMs": 1796241570000,
              "committedAtMs": 1796241420000
            },
            "currentValue": "10",
            "previousValue": "1024"
          }
        ],
        "incidentEventId": "EVT-401890da-5fb6-4caf-bd2b-c74e13ed8bf5",
        "correctionsApplied": []
      }
    },
    {
      "id": "HIS-EVT-c8a5803b-41ef-4161-b9f8-ecee4e4b2927",
      "entityId": "INC-453",
      "eventType": "status_changed",
      "actor": "attribution-engine",
      "tsMs": 1796427278031,
      "payload": {
        "to": "ATTRIBUTING",
        "from": "DETECTED",
        "command": "start_attribution",
        "version": 4,
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "incidentEventId": "EVT-c8a5803b-41ef-4161-b9f8-ecee4e4b2927"
      }
    },
    {
      "id": "HIS-EVT-492a22c6-24e1-40e2-9b91-9194e1cf27c0",
      "entityId": "INC-453",
      "eventType": "indicator_computed",
      "actor": "platform",
      "tsMs": 1796427278031,
      "payload": {
        "runId": "RUN-A-20261204233428-e254",
        "version": 3,
        "decision": "page",
        "actorKind": "system",
        "actorRole": "platform",
        "objective": 0.999,
        "firingTier": 1,
        "scenarioId": "A",
        "incidentTsMs": 1796241900000,
        "rawErrorRate": 0.142,
        "configVersion": 7,
        "removedByRule": {
          "canary": 0,
          "rate_limited": 0,
          "off_edge_path": 0,
          "retry_attempt": 0
        },
        "incidentEventId": "EVT-492a22c6-24e1-40e2-9b91-9194e1cf27c0",
        "metricPathAgrees": true,
        "singleWindowBurn": 141.99999999999986,
        "historyAssumption": "sustained",
        "userVisibleErrorRate": 0.142,
        "budgetConsumedFraction": 0.01643518518518517
      }
    },
    {
      "id": "HIS-EVT-48532612-5d49-4cf0-975f-d813ad6667cc",
      "entityId": "INC-453",
      "eventType": "severity_changed",
      "actor": "platform",
      "tsMs": 1796427278031,
      "payload": {
        "to": "SEV-1",
        "reason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
        "version": 2,
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "incidentEventId": "EVT-48532612-5d49-4cf0-975f-d813ad6667cc"
      }
    },
    {
      "id": "HIS-EVT-013fe595-77c1-4c83-a740-add24763fc07",
      "entityId": "INC-453",
      "eventType": "incident_detected",
      "actor": "platform",
      "tsMs": 1796427278031,
      "payload": {
        "summary": "payments-api: 14.20% user-visible errors (4,260 of 30,000), SLO decision page",
        "version": 1,
        "severity": "SEV-1",
        "actorKind": "system",
        "actorRole": "platform",
        "incidentTsMs": 1796241900000,
        "severityReason": "User-visible failures burn the 30-day budget at 142.0× over 60 min and 142.0× over 5 min, both above the tier 1 page threshold of 14.4×.",
        "incidentEventId": "EVT-013fe595-77c1-4c83-a740-add24763fc07"
      }
    }
  ]
}
```
