# CHA-BAGAN OPS AI কীভাবে বানিয়েছি — চিন্তার ধাপগুলো

টিমের জন্য সহজ বাংলায় একটা গাইড। একবার শুরু থেকে শেষ পর্যন্ত পড়ুন; তারপর এটাকে ম্যাপ হিসেবে ব্যবহার করুন।

---

## Part 1 — সমস্যাটা, এক নিঃশ্বাসে

Kolapata Pay একটা (বানানো) পেমেন্ট কোম্পানি। তাদের সিস্টেম প্রায় ২২টা ছোট program ("service") দিয়ে তৈরি, যারা একটা traffic controller ("service mesh")-এর মাধ্যমে একে অপরের সাথে কথা বলে। ইঞ্জিনিয়াররা Git-এর মাধ্যমে সবসময় এই controller-এর settings বদলায়।

কখনো একটা ছোট change পেমেন্ট নষ্ট করে দেয়। উদাহরণ (scenario A): কেউ `maxConnections` **২০০ থেকে ২০** করেছে, ফলে ১৪% পেমেন্ট fail করতে শুরু করেছে।

রাত ২টায় একজন ক্লান্ত ইঞ্জিনিয়ারকে দ্রুত ছয়টা প্রশ্নের উত্তর দিতে হয়:

| # | প্রশ্ন | Requirement |
|---|---|---|
| 1 | সমস্যা কি সত্যিই গুরুতর? কাউকে জাগাতে হবে? | R1 |
| 2 | কোন change এটা ঘটিয়েছে? | R2 |
| 3 | কারা আক্রান্ত, কতটা গুরুতর? | R3 |
| 4 | সবচেয়ে নিরাপদ fix কোনটা? | R4 |
| 5 | Fix একবারই চালানো, আর যাচাই করা কাজ করেছে কি না | R5 (+ R12) |
| 6 | সবকিছুর রেকর্ড রাখা | R6 |

**আমাদের কাজ:** এমন একটা tool বানানো যেটা এই ছয়টা প্রশ্নের উত্তর নিজে থেকে দেয়, প্রমাণসহ, আর মানুষের অনুমতি ছাড়া কোনো ঝুঁকির কাজ করে না। Problem statement-এর Part II আরও কঠিন requirement (R7–R17) আর কঠিন test outage (I–R) যোগ করে।

আমরা কোনো পেমেন্ট সিস্টেম **বানাচ্ছি না**। আমরা বানাচ্ছি **সেই tool যেটা পেমেন্ট সিস্টেমকে পাহারা দেয় আর ঠিক করতে সাহায্য করে**।

---

## Part 2 — কোথা থেকে শুরু করেছি

### Step 0: আগে পুরোটা পড়া (code লেখার আগে)

- PDF-টাকে text-এ রূপান্তর করেছি (`docs/problem-statement.txt`), যাতে খোঁজা যায়।
- প্রতিটা requirement (R1–R17) আর প্রতিটা scenario (A–R) `docs/requirements-map.md`-এ লিখে রেখেছি। এই ফাইলটাই আমাদের checklist হয়েছে।
- খেয়াল করেছি Part II বলছে "দুই part-ই বাধ্যতামূলক" — তাই আসল কাজ R1–R17, শুধু R1–R6 না।

**আগে কেন?** পুরো তালিকা না জেনে code শুরু করলে ভুল জিনিস বানানো হয়, পরে আবার বানাতে হয়।

### Step 1: কাঠামো বানানো (এক repo, চার অংশ)

```
packages/core      ← মস্তিষ্ক (শুধু logic, কোনো database বা network নেই)
packages/adapters  ← হাত (database, Git, telemetry, AI provider)
apps/web           ← চেহারা (Next.js পেজ + API)
apps/worker        ← পেছনের সহকারী (notification পাঠায়, পুরনো approval timeout করে)
```

সাথে Docker-এ Postgres, আর outage data রাখার জন্য `fixtures/`।

**মস্তিষ্ক আর হাত আলাদা কেন?** Problem statement (Section 19) একটা "hexagonal" design চায়। সহজ কথায়: মস্তিষ্ক কখনো সরাসরি বাইরের দুনিয়ার সাথে কথা বলে না; "port" (প্লাগ)-এর মাধ্যমে চায়। তাই হাত বদলানো যায় — আজ নকল data, কাল আসল Prometheus, Gemini বা rules engine — মস্তিষ্ক না ছুঁয়েই। এতে মস্তিষ্ক test করাও সহজ।

**যে বিকল্প নিইনি:** API route-এর ভেতরে logic রাখা। প্রথম দিন দ্রুত, কিন্তু ঠিকমতো test করা অসম্ভব আর নিয়মের বিরুদ্ধে।

### Step 2: Test data বানানো

Problem statement outage-গুলোর বর্ণনা দেয়, কিন্তু আমাদের আসল row দরকার: request, metric, log, trace, commit। আমরা একটা **generator** লিখেছি (`pnpm fixtures`) যেটা বর্ণনা থেকে প্রতিটা scenario বানায়, একটা random **seed** দিয়ে।

**হাতে লেখা ফাইল না, generator কেন?** প্রমাণ যে আমরা চিট করছি না। Seed বদলালে সব সংখ্যা বদলায় — তবুও tool সঠিক উত্তর খুঁজে পায়। কোথাও `if scenario == "A"` এমন hard-code নেই।

---

## Part 3 — যাত্রা, ধাপে ধাপে (আর প্রতিটা ধাপ কেন পরে এসেছে)

যে নিয়ম মেনেছি: **ইঞ্জিনিয়ার যে ক্রমে ভাবে, সেই ক্রমে বানানো।** কিছু ভুল হয়েছে না জেনে কারণ খোঁজা যায় না; কারণ না জেনে fix করা যায় না।

### Step 3: R1 — "সমস্যা কি সত্যিই গুরুতর?" (প্রথমে, কারণ সবকিছু এর উপর নির্ভর করে)

- ভালো আর খারাপ পেমেন্ট গোনা, **সৎভাবে**: retry হলেও একটা পেমেন্ট একবারই গোনা; test traffic (canary), internal traffic আর ইচ্ছাকৃতভাবে ফেরানো traffic বাদ।
- Promise (৯৯.৯%)-এর সাথে তুলনা → **burn rate** (অনুমোদিত failure কত দ্রুত খরচ হচ্ছে)।
- Problem statement-এর **৪ ধাপের burn ladder**: tier ১–২ কাউকে জাগায় (page), tier ৩–৪ ticket খোলে।

**এভাবে কেন?** সাধারণ "error > X" alarm হয় সারাক্ষণ বাজে, নয়তো আসল outage মিস করে। দুইটা time window (লম্বা + ছোট) দিয়ে burn rate হলো industry standard (Google SRE), আর statement-ও এটাই চায়।

**কোথায়:** `packages/core/src/slo/` · পেজ: **Overview**, **SLO policy**।

### Step 4: Database + API (ফলাফল save আর share করার জন্য)

- Postgres replay করা scenario আর তাদের data রাখে।
- API (`/api/...`) দিয়ে UI আর script প্রশ্ন করতে পারে: health, observations, SLO, scenario চালানো।

**NoSQL না, Postgres কেন?** আমাদের "ঠিক একবার" আর "সব-অথবা-কিছুই-না" দরকার (fix একবার চলবে; audit হারাবে না)। SQL transaction আর lock এটা দেয়। JSONB দিয়ে flexible field-ও রাখা যায়।

### Step 5: R2 + R3 — কারণ, ক্ষতি, গুরুত্ব

- **Attribution (R2):** error flag পড়া (যেমন `UO` = "connection overflow"), সাম্প্রতিক সব change-এর তালিকা, তারপর **মিলানো**: সময় (failure-এর ঠিক আগে change) + ধরন (connection limit change overflow ব্যাখ্যা করে)। বাকিগুলো বাদ দেওয়া আর কেন বাদ, তা বলা। প্রমাণের ID যোগ করা।
- প্রমাণ দুর্বল হলে → **"declined"** (সৎভাবে "জানি না")। কারণ আমাদের সিস্টেমের বাইরে হলে → **"external"**।
- **Blast radius (R3):** কোন user, route, merchant, service আক্রান্ত।
- **Severity:** burn rate আর blast radius থেকে SEV-1/2/3।

**বড় সিদ্ধান্ত — কারণ খুঁজবে কে, code না AI?** আমরা বেছে নিয়েছি **code (rules engine) কারণ খোঁজে; AI দ্বিতীয় মতামত দেয়।**
- Code প্রতিবার একই ফল দেয়, ব্যাখ্যা করা যায়, কখনো প্রমাণ বানায় না।
- AI key ছাড়াও কাজ করে।
- AI চাইলে ভিন্নমত দিতে পারে, মানুষ বেছে নেয়।

**যে বিকল্প নিইনি:** "LLM-কে জিজ্ঞেস করো কী ভেঙেছে"। এটা এমন commit বানিয়ে বলতে পারে যেটার অস্তিত্বই নেই — safety tool-এ এটা বিপজ্জনক।

**কোথায়:** `packages/core/src/attribution/`, `impact/` · পেজ: **Changes**, **Topology**, incident পেজ।

### Step 6: R4 — নিরাপদ fix plan

- Fix-এর একটা **সিঁড়ি**, সবচেয়ে নরমটা আগে: ভুল change revert → traffic সরানো → load কমানো / circuit-break → মানুষকে escalate। কখনো "সব restart করো" না (ভিকটিম service কারণ না)।
- প্রতিটা action একটা **safety chain** পার হয় (এখন ৯টা guard): সাম্প্রতিক মানুষের change, emergency change, self-healing controller, sync window, আগেই করা হয়েছে কি না, blast radius, autonomy level, মানুষের approval, আর silent-regression prediction।
- **Autonomy level L0–L3** ঠিক করে AI কতটা স্বাধীন। আমরা চালাই **L2**-তে: প্রতিটা fix-এ মানুষ লাগে।

**Guard কেন code-এ, AI-এর বাইরে?** নিয়ম AI-এর prompt-এ থাকলে চালাক input দিয়ে AI-কে ভুলিয়ে নিয়ম ভাঙানো যেত (scenario Q)। Code-কে কিছু বলে ভোলানো যায় না।

**কোথায়:** `packages/core/src/safety/`, `remediation/` · incident পেজ → **Recommended plan**।

### Step 7: Incident নিজে — ঘটনার ডায়েরি (R5, R6)

প্রতিটা incident রাখা হয় **event-এর তালিকা** হিসেবে ("detected", "X কারণ confirm করেছে", "Y approve করেছে", "executed", "verified", "closed")। বর্তমান status সেই তালিকা থেকে হিসাব করা হয়।

**এক status row না, event কেন?**
- **Audit log (R6) বিনামূল্যে পাওয়া যায়** — এটাই তো তালিকা।
- কিছু overwrite হয় না, তাই ইতিহাস বদলানো যায় না।
- দুইজন একসাথে click করলেও নষ্ট হয় না (version check)।

**Lifecycle** (statement-এর Section 9 থেকে): Detected → Attributed → Planning → Awaiting approval → Executing → Verifying → Resolved, পাশে Needs review আর Escalated।

**কোথায়:** `packages/core/src/lifecycle/`, `packages/adapters/src/db/incidentStore.ts` · পেজ: **Audit log**।

### Step 8: R5 — fix ঠিক একবার চালানো, Git-এর মাধ্যমে

- প্রতিটা fix-এর একটা **idempotency key** থাকে। Database এটা মনে রাখে, তাই দুইবার click করলেও একবার চলে। মাঝপথে crash হলে নিরাপদে অন্যজন দায়িত্ব নেয় (lease + fencing)।
- Fix যায় **Git-এর মাধ্যমে, saga হিসেবে**: safety check → revert PR খোলা → CI → Argo CD sync → যাচাই। প্রতিটা ধাপ undo করা যায়।

**Live সিস্টেমে সরাসরি patch না করে Git কেন?** Live config-এর মালিক Argo CD। Live-এ patch করলে Argo পুরনো মান ফিরিয়ে আনে (scenario G: "দুই রোবটের মারামারি")। উৎস (Git) ঠিক করলে রোবট নিজেই সেটা লাগিয়ে দেয়।

**কোথায়:** `packages/adapters/src/remediation/` · ADR 0002।

### Step 9: R12 — "সত্যিই কাজ করেছে?"

দুইটা আলাদা প্রশ্ন:
1. **কারণ কি সরেছে?** (setting কি ফিরেছে, overflow error কি থেমেছে?)
2. **Symptom কি ঠিক হয়েছে?** (customer কি আবার ঠিক আছে, আর কিছুক্ষণ ধরে টিকে আছে?)

দুটোই হ্যাঁ হলে তবেই বন্ধ। Scenario H: revert হয়েছে কিন্তু customer এখনও fail করছে → **escalate**, বারবার চেষ্টা না। Scenario M: কারণ সরেছে কিন্তু retry-র কারণে এখনও নষ্ট → মানুষের জন্য load-shed ধাপ আটকে রাখা। Data না থাকা কখনো "ঠিক হয়েছে" গণ্য হয় না।

### Step 10: AI agent (R15, R16)

- একটা **সীমাবদ্ধ agent**: দেখা → plan করা → tool দিয়ে কাজ → ভাবা, code দিয়ে বাঁধা সীমার মধ্যে (ধাপ, tool call, token, সময়)।
- শুধু **অনুমোদিত tool** ব্যবহার করতে পারে (metric, log, trace, change পড়া; কারণ/plan প্রস্তাব; PR-এর খসড়া, dry run হিসেবে)।
- **Guardrail** প্রতিটা output চেক করে: প্রমাণ থাকতে হবে, prompt-injection মানা যাবে না, নিজে approve করা যাবে না।
- Provider: **Gemini → DeepSeek → rules engine** (কখনো থামে না)।

**"কাজ করা agent" না, "প্রস্তাব দেওয়া agent" কেন?** Statement মানুষকে loop-এ রাখতে বলে। Agent সময় বাঁচায়; সিদ্ধান্ত মানুষের।

**কোথায়:** `packages/core/src/agent/`, `packages/adapters/src/reasoning/` · পেজ: **Agent**, incident পেজ → **AI agent card**।

### Step 11: Part II — কঠিন অংশ (R7–R14, R17, scenario I–R)

| Req | সহজ কথায় যা করেছি |
|---|---|
| R7 | Telemetry একটা আসল OpenTelemetry Collector দিয়ে Prometheus (metric), Loki (log), Tempo (trace)-এ যায় |
| R8 | ৭২ ঘণ্টার SLO, যেটা counter reset আর data gap সামলায় — **Reliability** পেজ |
| R9 | প্রমাণ খোঁজা হয় query দিয়ে; ১৫টা alarm একটা incident-এ জোড়া (scenario O) |
| R10 | সন্দেহজনক change-এর ranking; জটিল mechanism-এর রকমফের |
| R11 | Git saga; revert যদি পরের কোনো commit-এর সাথে conflict করে → জোর না করে "forward-fix" প্রস্তাব |
| R12 | কারণ আর symptom আলাদাভাবে যাচাই (Step 9) |
| R13 | আমাদের tool নিজেকেও monitor করে (নিজের metric, trace, Grafana-তে alert) |
| R14 | প্রতিটা incident-এর পর blameless review + ১৫টা replay-তে accuracy score |
| R17 | API-এর দুইটা কপি একটা load balancer-এর পেছনে |

### Step 12: UI

প্রথম দুইটা design "খুব সাধারণ" বলে বাতিল হয়েছিল। আমরা নতুন করে বানিয়েছি **Stripe dashboard-এর মানের, কিন্তু নিজেদের চা-সবুজ brand-এ**, light + dark theme সহ। Sidebar-এ প্রতিটা পেজের R-number দেখানো, যাতে judge-রা feature আর requirement মিলিয়ে দেখতে পারেন।

### Step 13: প্রমাণ করা (test আর check)

- প্রায় ৯০০টা automated test (হিসাব, প্রতিটা guard, প্রতিটা lifecycle ধাপ, প্রতিটা adapter contract, chaos test)।
- `pnpm check` ৭টা scenario script চালায়; `check:api`, `check:api-security`, `check:replay`, `check-r11-api` চলমান app-এ চেক করে।
- একটা **architecture test** fail করে যদি মস্তিষ্ক কখনো হাতকে import করে।

### Step 14: Review, মজবুত করা, আবার

আমরা আলাদা আলাদা review চালিয়েছি (bug, security, spec-এর ফাঁক) আর যা পাওয়া গেছে ঠিক করেছি: যেমন একটা request অন্য কারো role দাবি করতে পারত (এখন role আসে directory থেকে), "data নেই"-কে "সুস্থ" ধরা হতো (এখন না), crash-এর পর একটা fix তাত্ত্বিকভাবে দুইবার চলতে পারত (এখন fenced)। তারপর গতি: caching দিয়ে পেজ ~১৭ সেকেন্ড থেকে ১ সেকেন্ডের নিচে নেমেছে।

---

## Part 4 — শুরু থেকে শেষ পর্যন্ত একটা incident (scenario A)

1. Scenario A **replay** → ৩০,০০০ request Postgres-এ আসে।
2. **R1:** ১৪.২% পেমেন্ট fail → burn ১৪২× → Tier 1 → **page**।
3. **R2:** error বলছে `UO` (overflow) → commit `a41f9c2` (`maxConnections` ২০০ → ২০)-এর সাথে মেলে → বাকিগুলো বাদ → প্রমাণ যুক্ত।
4. **R3:** payments-api ভিকটিম, ledger-service সীমাবদ্ধ → **SEV-1**।
5. **R4:** plan = আগে Git-এ revert; safety chain → **platform-engineer-এর approval লাগবে** (আমরা L2-তে)।
6. **মানুষ** দেখে, কারণ লেখে, approve করে।
7. **R5:** fix একবার চলে → revert PR → CI → Argo sync।
8. **R12:** কারণ সরেছে ✓, customer ঠিক ✓ → **resolved**।
9. **R6:** উপরের প্রতিটা ধাপ **Audit log**-এ আছে, কে/কী/কখন/কেন সহ।
10. **R14:** একটা blameless review তৈরি হয়।

---

## Part 5 — বড় সিদ্ধান্তগুলো এক নজরে

| সিদ্ধান্ত | আমরা নিয়েছি | এর বদলে | কারণ |
|---|---|---|---|
| Code-এর গঠন | Hexagonal core + adapter | API route-এ logic | Spec চায়; test করা যায়; বদলানো যায় |
| Test data | Seed দিয়ে generator | হাতে লেখা ফাইল | প্রমাণ করে কিছু hard-code না |
| কারণ খোঁজা | Rules engine + AI-এর দ্বিতীয় মত | শুধু AI | বানানো প্রমাণ নেই; offline-এ চলে |
| Safety নিয়ম | AI-এর বাইরে code guard | Prompt-এ নিয়ম | AI-কে ভুলিয়ে ভাঙানো যায় না |
| Incident রাখা | Event তালিকা (event sourcing) | এক status row | Audit বিনামূল্যে; ইতিহাস হারায় না |
| Database | Postgres | NoSQL | ঠিক-একবার + সব-অথবা-কিছুই-না |
| Fix করা | Git revert saga | Live cluster patch | GitOps live patch উল্টে দেয় |
| "শেষ" মানে | কারণ সরেছে **আর** customer ঠিক | "Fix চলেছে" | Fix চলেও কাজ না করতে পারে (H, M) |
| AI provider | Gemini → DeepSeek → rules | একটা provider | কখনো থামে না |
| Autonomy | L2 (সব fix মানুষ approve করে) | পুরো auto | Spec মানুষকে loop-এ চায় |

---

## Part 6 — কোথায় কী আছে

| দেখতে চান… | পেজ | Code |
|---|---|---|
| গুরুতর কি? (R1) | Overview, SLO policy | `core/src/slo` |
| কারণ কী? (R2) | Changes, incident পেজ | `core/src/attribution` |
| কতটা বড়? (R3) | Topology | `core/src/impact` |
| নিরাপদ plan (R4) | Incident পেজ → plan | `core/src/safety`, `core/src/remediation` |
| Fix + যাচাই (R5, R12) | Incident পেজ → Approve | `web/src/server/incidents`, `adapters/src/remediation` |
| রেকর্ড (R6) | Audit log | `core/src/lifecycle`, `adapters/src/db` |
| AI agent (R15, R16) | Agent, incident AI card | `core/src/agent`, `adapters/src/reasoning` |
| Part II (R8, R14, M/N/O) | Reliability | `core/src/slo/advanced`, `core/src/learn`, `core/src/correlate` |
| Telemetry (R7, R13) | Grafana :3300 | `adapters/src/telemetry`, `infra/` |

---

## Part 7 — ছোট শব্দকোষ

- **SLI** — health score (% ভালো পেমেন্ট)। **SLO** — promise (৯৯.৯%)। **Error budget** — অনুমোদিত failure (০.১%)।
- **Burn rate** — budget কত দ্রুত খরচ হচ্ছে (১৪২× = অনেক বেশি দ্রুত)।
- **Page / ticket** — এখনই কাউকে জাগাও / অফিস সময়ে ঠিক করো।
- **Attribution** — যে change সমস্যা করেছে সেটা খুঁজে বের করা।
- **Blast radius** — কে আর কী আক্রান্ত।
- **Guard** — code-এর একটা নিয়ম, যেটা action-কে pass, hold (মানুষ লাগবে) বা block করতে পারে।
- **Autonomy L0–L3** — AI একা কতটা করতে পারবে।
- **Idempotent** — দুইবার করলেও একবার করার মতোই ফল।
- **Saga** — কয়েক ধাপের কাজ, যার প্রতিটা ধাপ undo করা যায়।
- **GitOps / Argo CD** — Git-ই আসল সত্য; একটা রোবট সেটা live সিস্টেমে কপি করে।
- **Fixture** — একটা scenario-র রেকর্ড করা নকল data।
- **Escalate** — মানুষের হাতে দেওয়া, কারণ tool নিরাপদে আর এগোতে পারছে না।
