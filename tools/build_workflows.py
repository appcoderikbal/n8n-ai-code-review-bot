#!/usr/bin/env python3
"""
Assembles the importable n8n workflow JSON files from the reviewed sources in
src/code/ plus prompts/.

Hand-maintaining a 100 KB workflow JSON with embedded JavaScript is how these
projects rot: the code in the repo drifts from the code in the canvas. Here the
JSON is a BUILD ARTIFACT. Edit src/code/*.js and prompts/*, then run:

    python tools/build_workflows.py

Outputs:
    workflows/01-github-pr-code-reviewer.json
    workflows/02-global-error-handler.json
"""
from __future__ import annotations

import json
import pathlib
import uuid

ROOT = pathlib.Path(__file__).resolve().parent.parent
CODE = ROOT / "src" / "code"
PROMPTS = ROOT / "prompts"
OUT = ROOT / "workflows"

NS = uuid.UUID("6f1b4f0a-2c3d-4e5f-8a9b-0c1d2e3f4a5b")


def uid(name: str) -> str:
    """Deterministic node ids, so rebuilds produce clean diffs."""
    return str(uuid.uuid5(NS, name))


def read(path: pathlib.Path) -> str:
    return path.read_text(encoding="utf-8")


def code(filename: str, **inject: str) -> str:
    """Load a Code-node source, substituting build-time placeholders."""
    src = read(CODE / filename)
    for key, value in inject.items():
        token = f"__{key}__"
        if token not in src:
            raise SystemExit(f"{filename}: placeholder {token} not found")
        src = src.replace(token, value)
    left = [t for t in ("__SYSTEM_PROMPT__", "__REVIEW_SCHEMA__") if t in src]
    if left:
        raise SystemExit(f"{filename}: unresolved placeholders {left}")
    return src


def node(name, ntype, version, pos, params, **extra):
    n = {
        "parameters": params,
        "id": uid(name),
        "name": name,
        "type": ntype,
        "typeVersion": version,
        "position": list(pos),
    }
    n.update(extra)
    return n


def sticky(name, pos, width, height, color, content):
    return node(name, "n8n-nodes-base.stickyNote", 1, pos,
                {"content": content, "height": height, "width": width, "color": color})


def wire(src, dest, src_output=0):
    """Accumulate into the n8n `connections` shape."""
    conns.setdefault(src, {}).setdefault("main", [])
    main = conns[src]["main"]
    while len(main) <= src_output:
        main.append([])
    main[src_output].append({"node": dest, "type": "main", "index": 0})


# =============================================================================
#  Shared fragments
# =============================================================================
GH_HEADERS = {
    "parameters": [
        {"name": "Authorization", "value": "=Bearer {{ $env.GITHUB_TOKEN }}"},
        {"name": "Accept", "value": "application/vnd.github+json"},
        {"name": "X-GitHub-Api-Version", "value": "2022-11-28"},
        {"name": "User-Agent", "value": "n8n-autonomous-pr-reviewer"},
    ]
}

SYSTEM_PROMPT = json.dumps(read(PROMPTS / "system-prompt.md"))
REVIEW_SCHEMA = json.dumps(json.loads(read(PROMPTS / "review.schema.json")), indent=2)

METRICS_SQL = """INSERT INTO review.pr_reviews (
  repo_full_name, pr_number, pr_action, pr_author, head_sha, delivery_id,
  files_changed, files_reviewed, files_skipped,
  findings_raw, findings_posted, findings_suppressed,
  sev_critical, sev_high, sev_medium, sev_low, sev_nit,
  cat_security, cat_bug, cat_quality, cat_performance,
  review_event, llm_provider, llm_model, llm_calls, llm_errors,
  prompt_tokens, completion_tokens, total_tokens, llm_latency_ms,
  total_latency_ms, status, posted, review_url, n8n_execution_id, details
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9,
  $10, $11, $12,
  $13, $14, $15, $16, $17,
  $18, $19, $20, $21,
  $22, $23, $24, $25, $26,
  $27, $28, $29, $30,
  $31, $32, $33, $34, $35, $36::jsonb
)
ON CONFLICT (delivery_id) WHERE delivery_id IS NOT NULL
DO UPDATE SET
  created_at      = now(),
  findings_posted = EXCLUDED.findings_posted,
  total_tokens    = EXCLUDED.total_tokens,
  status          = EXCLUDED.status,
  posted          = EXCLUDED.posted,
  review_url      = EXCLUDED.review_url,
  details         = EXCLUDED.details
RETURNING id;"""

ERROR_SQL = """INSERT INTO review.error_log (
  workflow_id, workflow_name, execution_id, execution_url, execution_mode,
  last_node, error_name, error_message, error_description, stack_trace,
  retry_of, fingerprint, alert_channel, raw
) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
RETURNING id;"""

# Measured against the Gemini free tier under load: single-file reviews took
# 114s, 189s, 247s and 437s, with frequent 503 "high demand" between them.
# 10 minutes covers the observed worst case with headroom. 503s fail in
# milliseconds, so retrying 3x is cheap; only a genuine timeout is expensive.
# Drop this (and raise REVIEW_MAX_FILES) once you are on a paid key.
LLM_TIMEOUT_MS = 600000

PG_CREDS = {"postgres": {"id": "prr-postgres-metrics", "name": "Postgres - PR Reviewer Metrics"}}


# =============================================================================
#  WORKFLOW 1 - Autonomous GitHub PR & Code-Quality Reviewer
# =============================================================================
conns: dict = {}
nodes = []

nodes.append(node(
    "GitHub Webhook", "n8n-nodes-base.webhook", 2, (-1240, 300),
    {
        "httpMethod": "POST",
        "path": "github-pr-review",
        "responseMode": "responseNode",
        # rawBody keeps the exact bytes GitHub signed, which is the only way an
        # HMAC check can be meaningful. Re-serialised JSON would never match.
        "options": {"rawBody": True},
    },
    webhookId=uid("webhook-github-pr-review"),
    notes="POST {{WEBHOOK_URL}}/webhook/github-pr-review",
))

nodes.append(node(
    "Verify Signature and Route", "n8n-nodes-base.code", 2, (-1020, 300),
    {"mode": "runOnceForAllItems", "jsCode": code("01-verify-and-route.js")},
    alwaysOutputData=True,
))

nodes.append(node(
    "Is Reviewable Event", "n8n-nodes-base.if", 2.2, (-800, 300),
    {
        "conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose", "version": 2},
            "combinator": "and",
            "conditions": [
                {"id": "cond-verified", "leftValue": "={{ $json.verified }}", "rightValue": "",
                 "operator": {"type": "boolean", "operation": "true", "singleValue": True}},
                {"id": "cond-review", "leftValue": "={{ $json.shouldReview }}", "rightValue": "",
                 "operator": {"type": "boolean", "operation": "true", "singleValue": True}},
            ],
        },
        "looseTypeValidation": True,
        "options": {},
    },
))

nodes.append(node(
    "Respond 202 Accepted", "n8n-nodes-base.respondToWebhook", 1.1, (-580, 180),
    {
        "respondWith": "json",
        "responseBody": "={{ JSON.stringify({ accepted: true, delivery: $json.delivery, repo: $json.repoFullName, pr: $json.prNumber }) }}",
        # The status code lives under options on this node; set as a sibling of
        # respondWith it is silently ignored and every reply comes back 200.
        "options": {"responseCode": 202},
    },
    notes="Answer GitHub inside its 10s delivery budget, then keep working.",
))

nodes.append(node(
    "Respond Not Processed", "n8n-nodes-base.respondToWebhook", 1.1, (-580, 440),
    {
        "respondWith": "json",
        "responseBody": "={{ JSON.stringify({ accepted: false, reason: $json.reason }) }}",
        # 401 for a failed signature check, 202 for a valid but uninteresting
        # delivery - so GitHub's webhook UI shows real failures in red.
        "options": {"responseCode": "={{ $json.verified ? 202 : 401 }}"},
    },
))

nodes.append(node(
    "GitHub Fetch PR Files", "n8n-nodes-base.httpRequest", 4.2, (-360, 180),
    {
        "method": "GET",
        "url": "=https://api.github.com/repos/{{ $json.repoFullName }}/pulls/{{ $json.prNumber }}/files",
        "sendQuery": True,
        "queryParameters": {"parameters": [{"name": "per_page", "value": "100"}]},
        "sendHeaders": True,
        "headerParameters": GH_HEADERS,
        "options": {
            "timeout": 30000,
            # GitHub caps this endpoint at 3000 files / 300 per listing; three
            # pages is the practical ceiling for a reviewable PR anyway.
            "pagination": {
                "pagination": {
                    "paginationMode": "updateAParameterInEachRequest",
                    "parameters": {"parameters": [
                        {"type": "qs", "name": "page", "value": "={{ $pageCount + 1 }}"}
                    ]},
                    "paginationCompleteWhen": "other",
                    "completeExpression": "={{ $response.body.length < 100 }}",
                    "limitPagesFetched": True,
                    "maxRequests": 3,
                    "requestInterval": 250,
                },
            },
        },
    },
    retryOnFail=True, maxTries=3, waitBetweenTries=5000,
))

nodes.append(node(
    "Filter Reviewable Files", "n8n-nodes-base.code", 2, (-140, 180),
    {"mode": "runOnceForAllItems", "jsCode": code("02-filter-files.js")},
    alwaysOutputData=True,
))

nodes.append(node(
    "Any Files To Review", "n8n-nodes-base.if", 2.2, (80, 180),
    {
        "conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose", "version": 2},
            "combinator": "and",
            "conditions": [
                {"id": "cond-reviewable", "leftValue": "={{ $json.reviewable }}", "rightValue": "",
                 "operator": {"type": "boolean", "operation": "true", "singleValue": True}},
            ],
        },
        "looseTypeValidation": True,
        "options": {},
    },
))

nodes.append(node(
    "Loop Over Files", "n8n-nodes-base.splitInBatches", 3, (320, 80),
    {"batchSize": 1, "options": {"reset": False}},
    notes="One file per iteration: bounded memory, and a clean place to throttle.",
))

nodes.append(node(
    "Build LLM Request", "n8n-nodes-base.code", 2, (560, 240),
    {"mode": "runOnceForAllItems",
     "jsCode": code("03-build-llm-request.js",
                    SYSTEM_PROMPT=SYSTEM_PROMPT, REVIEW_SCHEMA=REVIEW_SCHEMA)},
))

nodes.append(node(
    "LLM Review File", "n8n-nodes-base.httpRequest", 4.2, (780, 240),
    {
        "method": "POST",
        "url": "={{ $json.url }}",
        "sendHeaders": True,
        "specifyHeaders": "json",
        "jsonHeaders": "={{ JSON.stringify($json.headers) }}",
        "sendBody": True,
        "contentType": "json",
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify($json.body) }}",
        "options": {"timeout": LLM_TIMEOUT_MS, "redirect": {"redirect": {}}},
    },
    # Free tiers rate-limit aggressively. Five tries at 5s covers a burst 429;
    # continueRegularOutput means one unlucky file degrades instead of killing
    # the whole review (the parser records it and the summary says so).
    retryOnFail=True, maxTries=3, waitBetweenTries=5000,
    onError="continueRegularOutput",
    alwaysOutputData=True,
    notes="URL, headers and body all come from the previous node. 5min timeout: the free tier is slow.",
))

nodes.append(node(
    "Parse and Validate Review", "n8n-nodes-base.code", 2, (1000, 240),
    {"mode": "runOnceForAllItems", "jsCode": code("04-parse-validate.js")},
    alwaysOutputData=True,
))

nodes.append(node(
    "Gatekeeper Score and Format", "n8n-nodes-base.code", 2, (600, -120),
    {"mode": "runOnceForAllItems", "jsCode": code("05-gatekeeper.js")},
    alwaysOutputData=True,
))

nodes.append(node(
    "Should Post Review", "n8n-nodes-base.if", 2.2, (820, -120),
    {
        "conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose", "version": 2},
            "combinator": "and",
            "conditions": [
                {"id": "cond-post", "leftValue": "={{ $json.shouldPost }}", "rightValue": "",
                 "operator": {"type": "boolean", "operation": "true", "singleValue": True}},
            ],
        },
        "looseTypeValidation": True,
        "options": {},
    },
))

nodes.append(node(
    "GitHub Post Review", "n8n-nodes-base.httpRequest", 4.2, (1060, -220),
    {
        "method": "POST",
        "url": "=https://api.github.com/repos/{{ $json.repoFullName }}/pulls/{{ $json.prNumber }}/reviews",
        "sendHeaders": True,
        "headerParameters": GH_HEADERS,
        "sendBody": True,
        "contentType": "json",
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify($json.reviewPayload) }}",
        "options": {"timeout": 30000},
    },
    retryOnFail=True, maxTries=3, waitBetweenTries=5000,
    onError="continueErrorOutput",
    notes="Error output -> summary-only fallback (GitHub 422s on stale diff positions).",
))

nodes.append(node(
    "GitHub Post Summary Fallback", "n8n-nodes-base.httpRequest", 4.2, (1300, -40),
    {
        "method": "POST",
        "url": "=https://api.github.com/repos/{{ $('Gatekeeper Score and Format').first().json.repoFullName }}/pulls/{{ $('Gatekeeper Score and Format').first().json.prNumber }}/reviews",
        "sendHeaders": True,
        "headerParameters": GH_HEADERS,
        "sendBody": True,
        "contentType": "json",
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify($('Gatekeeper Score and Format').first().json.fallbackPayload) }}",
        "options": {"timeout": 30000},
    },
    retryOnFail=True, maxTries=2, waitBetweenTries=5000,
    onError="continueRegularOutput", alwaysOutputData=True,
))

nodes.append(node(
    "Build Metrics Row", "n8n-nodes-base.code", 2, (1540, -120),
    {"mode": "runOnceForAllItems", "jsCode": code("06-build-metrics-row.js")},
    alwaysOutputData=True,
))

nodes.append(node(
    "Postgres Log Metrics", "n8n-nodes-base.postgres", 2.5, (1760, -120),
    {
        "operation": "executeQuery",
        "query": METRICS_SQL,
        "options": {"queryReplacement": "={{ $json.values }}"},
    },
    credentials=PG_CREDS,
    # Observability must never be able to fail the thing it observes.
    onError="continueRegularOutput",
    retryOnFail=True, maxTries=2, waitBetweenTries=5000,
    alwaysOutputData=True,
))

# --- canvas documentation ----------------------------------------------------
nodes.append(sticky("Note Ingress", (-1280, 20), 700, 240, 4, """## 1 · Secure ingress

**GitHub Webhook** runs with `rawBody` so the exact signed bytes survive.
**Verify Signature and Route** recomputes `HMAC-SHA256(secret, rawBody)` with
WebCrypto and compares in constant time, then applies deterministic gates:
action allow-list, repo allow-list, draft/bot policy, PR still open.

A reply goes back inside GitHub's 10 second budget (`202`), or `401` on a bad
signature, before any slow work begins."""))

nodes.append(sticky("Note Filter", (-400, 20), 620, 240, 5, """## 2 · Deterministic filter

Before a single token is spent, **Filter Reviewable Files** drops lockfiles,
minified bundles, binaries, vendored/build paths, deletions and oversized
changes, then ranks the survivors by risk and caps the batch.

It also rebuilds NEW-file line numbers from each hunk header, producing the
`validLines` set. Commenting on a line outside that set is a hard HTTP 422 from
GitHub, so this is what makes inline review work at all."""))

nodes.append(sticky("Note LLM", (540, 400), 680, 260, 3, """## 3 · The model, boxed in

One file per iteration. **Build LLM Request** targets Gemini *or* Groq from
`$env.LLM_PROVIDER` — URL, headers and body are all data, so the HTTP node is
provider-agnostic and swapping vendors is a `.env` edit.

Structured output is enforced at the API layer (Gemini `responseSchema`, Groq
`json_schema`/`json_object`) **and** re-validated locally in
**Parse and Validate Review**, which coerces, clamps and discards anything that
does not match the contract. Never trust generated JSON."""))

nodes.append(sticky("Note Gatekeeper", (540, -480), 760, 320, 6, """## 4 · Policy in code, not in the prompt

**Gatekeeper Score and Format** is where the product decisions live, in
deterministic JavaScript tuned by environment variables:

* discard anything below `REVIEW_MIN_CONFIDENCE`; nits need a higher bar
* deduplicate the same root cause reported twice
* cap findings per file and inline comments per review
* findings pinned to a hallucinated line are demoted to file-level notes
  rather than being thrown away — or rejected by GitHub
* decide `COMMENT` vs `REQUEST_CHANGES`

If GitHub still rejects the inline positions, the error output posts the same
review as a summary. Metrics land in Postgres on every path."""))

# --- graph -------------------------------------------------------------------
wire("GitHub Webhook", "Verify Signature and Route")
wire("Verify Signature and Route", "Is Reviewable Event")
wire("Is Reviewable Event", "Respond 202 Accepted", 0)        # true
wire("Is Reviewable Event", "Respond Not Processed", 1)       # false
wire("Respond 202 Accepted", "GitHub Fetch PR Files")
wire("GitHub Fetch PR Files", "Filter Reviewable Files")
wire("Filter Reviewable Files", "Any Files To Review")
wire("Any Files To Review", "Loop Over Files", 0)             # true  -> review
wire("Any Files To Review", "Gatekeeper Score and Format", 1) # false -> report
wire("Loop Over Files", "Gatekeeper Score and Format", 0)     # output 0 = done
wire("Loop Over Files", "Build LLM Request", 1)               # output 1 = loop
wire("Build LLM Request", "LLM Review File")
wire("LLM Review File", "Parse and Validate Review")
wire("Parse and Validate Review", "Loop Over Files")          # accumulate
wire("Gatekeeper Score and Format", "Should Post Review")
wire("Should Post Review", "GitHub Post Review", 0)
wire("Should Post Review", "Build Metrics Row", 1)
wire("GitHub Post Review", "Build Metrics Row", 0)            # success
wire("GitHub Post Review", "GitHub Post Summary Fallback", 1) # error output
wire("GitHub Post Summary Fallback", "Build Metrics Row")
wire("Build Metrics Row", "Postgres Log Metrics")

workflow_main = {
    "name": "01 - Autonomous GitHub PR and Code-Quality Reviewer",
    "nodes": nodes,
    "connections": conns,
    "active": False,
    "settings": {
        "executionOrder": "v1",
        "saveManualExecutions": True,
        "saveExecutionProgress": True,
        "saveDataErrorExecution": "all",
        "saveDataSuccessExecution": "all",
        "callerPolicy": "workflowsFromSameOwner",
        "executionTimeout": 3600,
        "timezone": "UTC",
    },
    "pinData": {},
    "tags": [],
    "meta": {"templateCredsSetupCompleted": False},
    "versionId": uid("workflow-main-version"),
}


# =============================================================================
#  WORKFLOW 2 - Global Error Handler
# =============================================================================
conns = {}
nodes = []

def bool_if(name, pos, expr, cond_id):
    return node(name, "n8n-nodes-base.if", 2.2, pos, {
        "conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose", "version": 2},
            "combinator": "and",
            "conditions": [{
                "id": cond_id, "leftValue": expr, "rightValue": "",
                "operator": {"type": "boolean", "operation": "true", "singleValue": True},
            }],
        },
        "looseTypeValidation": True,
        "options": {},
    })


nodes.append(node(
    "Error Trigger", "n8n-nodes-base.errorTrigger", 1, (-600, 300), {},
    notes="Fires for every workflow that names this one under Settings > Error workflow.",
))

nodes.append(node(
    "Format Alert", "n8n-nodes-base.code", 2, (-380, 300),
    {"mode": "runOnceForAllItems", "jsCode": code("07-format-error-alert.js")},
    alwaysOutputData=True,
))

nodes.append(bool_if("Telegram Enabled", (-140, 140), "={{ $json.sendTelegram }}", "cond-telegram"))
nodes.append(bool_if("Email Enabled", (-140, 460), "={{ $json.sendEmail }}", "cond-email"))

nodes.append(node(
    "Send Telegram Alert", "n8n-nodes-base.httpRequest", 4.2, (120, 60),
    {
        # Plain HTTP rather than the Telegram node: no credential to create, and
        # the bot token stays an environment variable like every other secret.
        "method": "POST",
        "url": "=https://api.telegram.org/bot{{ $env.TELEGRAM_BOT_TOKEN }}/sendMessage",
        "sendBody": True,
        "contentType": "json",
        "specifyBody": "json",
        "jsonBody": "={{ JSON.stringify({ chat_id: $env.TELEGRAM_CHAT_ID, text: $json.telegramText, parse_mode: 'HTML', disable_web_page_preview: true }) }}",
        "options": {"timeout": 15000},
    },
    retryOnFail=True, maxTries=3, waitBetweenTries=5000,
    onError="continueRegularOutput", alwaysOutputData=True,
))

nodes.append(node(
    "Send Email Alert", "n8n-nodes-base.emailSend", 2.1, (120, 460),
    {
        "fromEmail": "={{ $env.ALERT_EMAIL_FROM }}",
        "toEmail": "={{ $env.ALERT_EMAIL_TO }}",
        "subject": "={{ $json.subject }}",
        "emailFormat": "html",
        "html": "={{ $json.emailHtml }}",
        "options": {},
    },
    retryOnFail=True, maxTries=2, waitBetweenTries=5000,
    onError="continueRegularOutput", alwaysOutputData=True,
    # Shipped disabled: n8n refuses to activate a workflow whose node points at
    # a credential that does not exist, and SMTP is optional here (Telegram and
    # Postgres cover alerting on their own). To enable email: create an SMTP
    # credential, attach it to this node, then re-enable the node.
    disabled=True,
    notes="Disabled by default. Create an SMTP credential, attach it, then enable.",
))

nodes.append(node(
    "Build Error Row", "n8n-nodes-base.code", 2, (-140, 740),
    {"mode": "runOnceForAllItems", "jsCode": (
        "// Ordered parameters for the review.error_log INSERT.\n"
        "const e = $json;\n"
        "return [{ json: { values: [\n"
        "  e.workflowId, e.workflowName, e.executionId, e.executionUrl, e.mode,\n"
        "  e.lastNode, e.errorName, e.errorMessage, e.errorDescription, e.stack,\n"
        "  e.retryOf, e.fingerprint, e.channel, e.raw,\n"
        "] } }];\n"
    )},
))

nodes.append(node(
    "Postgres Log Error", "n8n-nodes-base.postgres", 2.5, (120, 740),
    {"operation": "executeQuery", "query": ERROR_SQL,
     "options": {"queryReplacement": "={{ $json.values }}"}},
    credentials=PG_CREDS,
    onError="continueRegularOutput", alwaysOutputData=True,
))

nodes.append(sticky("Note Error Handler", (-640, -140), 900, 380, 3, """## Global Error Handler

Attach it once per workflow: **Workflow menu → Settings → Error workflow →
`02 - Global Error Handler`**. It then fires on any unhandled failure, on a
failed trigger, and on a failed manual run.

**Format Alert** normalises the two payload shapes n8n emits (`execution` vs
`trigger`), escapes everything for HTML, truncates the stack to 12 frames and
Telegram's text to its 4096-character ceiling, and derives a `fingerprint` so
repeat failures group cleanly.

Fan-out is intentional and independent:

| Branch | Enabled by | Notes |
|---|---|---|
| Telegram | `ALERT_CHANNEL` + `TELEGRAM_BOT_TOKEN` | plain HTTP, no credential object |
| Email | `ALERT_CHANNEL` + `ALERT_EMAIL_TO` | needs an SMTP credential |
| Postgres | always | `review.error_log`, for trend analysis |

Every delivery node is `onError: continueRegularOutput` — a dead SMTP server
must not take down the alerter itself. Silence is the one failure mode an error
handler cannot have."""))

wire("Error Trigger", "Format Alert")
wire("Format Alert", "Telegram Enabled")
wire("Format Alert", "Email Enabled")
wire("Format Alert", "Build Error Row")
wire("Telegram Enabled", "Send Telegram Alert", 0)
wire("Email Enabled", "Send Email Alert", 0)
wire("Build Error Row", "Postgres Log Error")

workflow_error = {
    "name": "02 - Global Error Handler",
    "nodes": nodes,
    "connections": conns,
    "active": False,
    "settings": {
        "executionOrder": "v1",
        "saveManualExecutions": True,
        "saveDataErrorExecution": "all",
        "saveDataSuccessExecution": "all",
        "callerPolicy": "workflowsFromSameOwner",
        "executionTimeout": 120,
        "timezone": "UTC",
    },
    "pinData": {},
    "tags": [],
    "meta": {"templateCredsSetupCompleted": False},
    "versionId": uid("workflow-error-version"),
}


# =============================================================================
#  Emit + self-check
# =============================================================================
def validate(wf: dict) -> None:
    names = [n["name"] for n in wf["nodes"]]
    assert len(names) == len(set(names)), f"duplicate node names in {wf['name']}"
    for src, spec in wf["connections"].items():
        assert src in names, f"{wf['name']}: connection from unknown node {src!r}"
        for branch in spec["main"]:
            for link in branch:
                assert link["node"] in names, f"{wf['name']}: link to unknown node {link['node']!r}"
    for n in wf["nodes"]:
        js = n["parameters"].get("jsCode")
        if js and ("__SYSTEM_PROMPT__" in js or "__REVIEW_SCHEMA__" in js):
            raise SystemExit(f"{n['name']}: unresolved placeholder")

    # The artifact is committed to a public portfolio repo, so a real token must
    # be structurally impossible to ship. Every secret is read via $env at run
    # time; nothing credential-shaped may appear in the JSON itself.
    blob = json.dumps(wf)
    for marker in ("ghp_", "github_pat_", "AIzaSy", "xoxb-", "-----BEGIN"):
        if marker in blob:
            raise SystemExit(f"{wf['name']}: possible hardcoded secret ({marker!r})")
    if wf is workflow_main:
        for required in ("$env.GITHUB_TOKEN", "GEMINI_API_KEY",
                         "GITHUB_WEBHOOK_SECRET", "REVIEW_MIN_CONFIDENCE"):
            if required not in blob:
                raise SystemExit(f"{wf['name']}: expected {required} to be referenced")


OUT.mkdir(parents=True, exist_ok=True)
for filename, wf in (
    ("01-github-pr-code-reviewer.json", workflow_main),
    ("02-global-error-handler.json", workflow_error),
):
    validate(wf)
    path = OUT / filename
    path.write_text(json.dumps(wf, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    real = [n for n in wf["nodes"] if n["type"] != "n8n-nodes-base.stickyNote"]
    print(f"wrote {path.relative_to(ROOT)}  ({len(real)} nodes, {path.stat().st_size:,} bytes)")
