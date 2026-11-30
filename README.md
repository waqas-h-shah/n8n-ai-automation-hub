# n8n AI Automation Hub

Production-shaped n8n workflows for support, lead triage, document extraction, and AI runtime auditing, plus a custom TypeScript node that validates model output before anything is sent or written.

The workflows are inactive on import. They do not contain API keys. Credentials, channel IDs, and the encryption key are supplied in n8n or in `.env`.

## Architecture

```mermaid
flowchart LR
  subgraph ingress [Ingress]
    Webhook[Authenticated webhooks]
    Slack[Slack trigger]
    Email[IMAP email]
  end

  subgraph hub [n8n queue mode]
    Support[RAG Support Assistant]
    Leads[AI Lead Enrichment Triage]
    Docs[Document to CRM Pipeline]
    Eval[AI Workflow Eval Monitor]
    Guard[AI Guardrail Router]
  end

  subgraph data [State]
    Postgres[(Postgres)]
    Redis[(Redis)]
    Qdrant[(Qdrant)]
  end

  Webhook --> Support
  Slack --> Support
  Webhook --> Leads
  Webhook --> Docs
  Email --> Docs
  Support --> Guard
  Leads --> Guard
  Docs --> Guard
  Guard --> Postgres
  Support --> Qdrant
  Eval --> Postgres
  hub --> Redis
```

The main process receives triggers. Redis queues executions. Workers run them. Code nodes run on the external task runners. The guardrail node runs inside the n8n process. Postgres stores both n8n state and the `hub` schema the workflows write.

## Workflow catalog

| File | Workflow name | Trigger | Outcome |
| --- | --- | --- | --- |
| `workflows/01-rag-support-assistant.json` | RAG Support Assistant | Header-auth webhook and Slack message | Classify, embed, retrieve, draft a grounded JSON answer, then auto-reply or escalate |
| `workflows/02-ai-lead-enrichment-triage.json` | AI Lead Enrichment Triage | Header-auth webhook | Enrich, score against an ICP schema, upsert hot, warm, nurture, or review, and page Slack for hot leads |
| `workflows/03-document-to-crm-pipeline.json` | Document to CRM Pipeline | Header-auth webhook and IMAP | Extract text or PDF, pull contract entities, create a CRM record only when the guardrail passes |
| `workflows/04-ai-workflow-eval-monitor.json` | AI Workflow Eval Monitor | Hourly schedule, plus a manual trigger | Aggregate `hub.ai_run_log` for 24 hours and post a Slack digest when an SLO breaks |

Each canvas has sticky notes for the operator path, credentials, and failure behavior. External calls set `retryOnFail` (3 attempts) and `onError: continueErrorOutput`. The error output goes to a dead-letter tail, an error sink, or a named fallback.

## AI Guardrail Router

Package `n8n-nodes-ai-guardrail-router`. The node class is `AiGuardrailRouter` and the node name is `aiGuardrailRouter`.

Docker loads it with `N8N_CUSTOM_EXTENSIONS`, which registers the node as `CUSTOM.aiGuardrailRouter`. That is the type stored in the workflow JSON. Installed from npm, the type is `n8n-nodes-ai-guardrail-router.aiGuardrailRouter`.

Three outputs:

| Output | When |
| --- | --- |
| Pass | Schema valid, no blocking PII or injection findings, confidence at or above the pass threshold |
| Review | Confidence is in the review band, or a policy says to review PII or injection |
| Reject | Invalid JSON, schema failure, missing or impossible confidence, injection or PII policy set to reject, or inverted thresholds |

The input item is preserved. A `guardrail` object is added with `route`, `reasons`, `findings`, `confidence`, `schemaValid`, and `parsed`.

### Parameters

| Parameter | Default | Role |
| --- | --- | --- |
| Input Source | JSON Field | Read one field, or the whole item |
| Field Path | `modelOutput` | Dot path, including numeric segments such as `choices.0.message.content` |
| JSON Schema | answer + confidence | Required. Objects and JSON strings are accepted |
| Confidence Field | `confidence` | Dot path relative to the parsed payload |
| Pass Threshold | 0.8 | Inclusive pass cutoff |
| Review Threshold | 0.5 | Inclusive review cutoff. Must be less than or equal to the pass threshold |
| Require Confidence | true | Missing confidence rejects |
| PII Policy | review | `review`, `reject`, or `allow` |
| Injection Policy | reject | `reject` or `review` |

PII heuristics cover email, phone, SSN, Luhn-valid card numbers, and checksum-valid IBANs. Injection heuristics look for instruction overrides, jailbreak markers, and chat control tokens. Ordinary text such as "ignore previous invoice" is not a match. Findings are still attached when PII policy is `allow`; they do not change the route.

### Schema subset

Supported keywords: `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`, `null`, and arrays of those), `properties`, `required`, `additionalProperties` as a boolean, `items`, `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `pattern`, and `format`.

Enforced formats are `email`, `date`, `date-time`, `uuid`, and `uri`. Unknown formats are ignored. Combinators such as `oneOf`, `anyOf`, `$ref`, and `additionalProperties` as a schema fail closed with `schema_unsupported`, so a keyword this node does not implement cannot silently pass.

### Build

```bash
npm ci
npm run build
```

`npm run build` compiles `nodes/AiGuardrailRouter` to `dist/` and copies `aiGuardrail.svg`. The routing rules live in `nodes/AiGuardrailRouter/engine.ts` and do not import n8n, so the unit tests exercise them directly.

## Self-hosted quickstart

Requirements: Docker Compose, Node.js 22 or newer for the node build.

```bash
cp .env.example .env
# Replace N8N_ENCRYPTION_KEY, N8N_RUNNERS_AUTH_TOKEN, and both Postgres passwords.
npm ci
npm run build
docker compose up -d
```

Open `http://localhost:5678` and create the owner account. Then create credentials and import the workflows:

```bash
./scripts/import-workflows.sh
```

| Credential name | Type | Used by |
| --- | --- | --- |
| Support Webhook Auth, Lead Webhook Auth, Document Webhook Auth | Header Auth | Webhook triggers |
| LLM API | Header Auth | Chat completions and embeddings. Put the bearer token in the credential, not the workflow |
| Enrichment API | Header Auth | Lead enrichment |
| CRM API | Header Auth | Lead and document upserts |
| Slack account | Slack API | Triggers and alerts |
| Hub Postgres | Postgres | Same database as n8n, schema `hub`. User is `POSTGRES_NON_ROOT_USER` |
| IMAP account | IMAP | Document email trigger |

Set the Slack channel placeholders (`SET_SLACK_SUPPORT_CHANNEL_ID`, `SET_SLACK_ESCALATION_CHANNEL_ID`, `SET_SLACK_HOT_LEAD_CHANNEL_ID`, `SET_SLACK_DOC_REVIEW_CHANNEL_ID`, `SET_SLACK_EVAL_CHANNEL_ID`) before activating. Base URLs and models are non-secret fields on each workflow's Apply Config node. `N8N_BLOCK_ENV_ACCESS_IN_NODE` stays true, so expressions cannot read the environment.

Qdrant is optional:

```bash
docker compose --profile vector up -d
./scripts/init-qdrant.sh support_kb
```

The support workflow searches `http://qdrant:6333` for collection `support_kb` with 1536-dimensional cosine vectors, matching `text-embedding-3-small`. A search failure takes Retrieval Fallback: the model is asked to answer with no snippets, and empty context clamps confidence into the review band.

Queue mode is on by default. The main container, `n8n-worker`, and both runner containers must stay on the same `N8N_VERSION`.

Export does not overwrite `workflows/`. It writes a copy to `exports/`:

```bash
./scripts/export-workflows.sh
```

## Production practices

**Idempotency.** Support, lead, and document writes use the caller-supplied external id as the primary key and `ON CONFLICT` to update. The eval digest uses one row per UTC hour (`eval:{YYYY-MM-DDTHH}`). Slack bot messages and replies prefixed with `[support-bot]` are dropped so the support workflow cannot answer itself.

**Dead letters.** Infrastructure failures insert `hub.dead_letters` and an `error` row in `hub.ai_run_log`, then alert Slack. Webhook callers receive a generic body. Internal error text stays in the table. If Postgres itself is down, the branch stops on Error Sink and the n8n execution log is the record. Guardrail rejects are not treated as transport failures: support and lead review routes escalate, and a schema reject does not create a CRM record.

**Reply after persistence.** Domain rows and `hub.ai_run_log` are written before the customer response. A later Slack failure cannot erase the decision. Post-reply notification failures stop on Alert Fallback so the webhook is not answered twice.

**Secrets.** Workflow JSON is scanned for key material (`sk-`, `AKIA`, Slack `xox*`, `ghp_`, private keys, bearer tokens, and raw `apiKey` / `password` / `token` assignments). Placeholders such as `SET_...` and `={{ }}` expressions are allowed. Header Auth credentials hold the real values.

**Degrade instead of invent.** Enrichment and Qdrant failures continue with an empty payload and a confidence clamp. The model is instructed not to fill missing revenue, employee counts, or contract parties.

**Eval definitions.** `fallback` means the guardrail route was not pass. `hallucination_flag` means the draft was ungrounded or flagged by the model. `status = error` means a dead letter. A workflow pages only after it has at least `minSamples` runs (default 20) inside 24 hours and crosses p95 latency (8000 ms), fallback rate (0.15), hallucination rate (0.05), or error rate (0.10). Thresholds live on Apply Thresholds.

**Node execution.** Custom-node code is not sandboxed on the task runner. Keep the package dependency-free at runtime so the worker can load it with `NODE_PATH` pointed at n8n's own `n8n-workflow`. Schema patterns longer than 200 characters, or patterns with a nested quantifier, are rejected.

## Development

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run validate:workflows
```

`npm run validate:workflows` checks every file in `workflows/`:

- JSON parses and `settings.executionOrder` is `v1`
- node ids and names are unique
- every connection source and target exists, with no duplicate links on a branch
- HTTP, Postgres, Slack, Extract from File, Respond to Webhook, and the guardrail node use an error output that lands on a Dead Letter, Error Sink, or Fallback node
- retrying nodes set `retryOnFail` and `maxTries` of at least 2
- a sticky note documents the workflow
- no hardcoded secrets
- `README.md` lists each workflow file and workflow name, and does not list a file that is missing

CI runs the same steps on Node.js 22.

## Layout

```text
nodes/AiGuardrailRouter/   community node and pure guardrail engine
src/validator/             workflow JSON validator
scripts/                   validator CLI, asset copy, import, export, Qdrant init
tests/                     engine, node, and validator tests
workflows/                 importable n8n workflows
docker/postgres/           n8n role bootstrap and hub schema
docker-compose.yml         n8n, worker, runners, Postgres, Redis, optional Qdrant
```
