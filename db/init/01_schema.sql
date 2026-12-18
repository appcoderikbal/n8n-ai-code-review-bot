-- =============================================================================
--  Autonomous GitHub PR & Code-Quality Reviewer - metrics warehouse
--  Applied automatically on first boot of an empty postgres volume.
--  Re-apply manually after edits:
--    docker compose exec -T postgres psql -U n8n -d n8n < db/init/01_schema.sql
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS review;

-- -----------------------------------------------------------------------------
-- One row per completed review run (success OR degraded).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review.pr_reviews (
    id                  BIGSERIAL PRIMARY KEY,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),

    -- GitHub context -----------------------------------------------------------
    repo_full_name      TEXT         NOT NULL,
    pr_number           INTEGER      NOT NULL,
    pr_action           TEXT         NOT NULL,
    pr_author           TEXT,
    head_sha            TEXT,
    delivery_id         TEXT,

    -- Deterministic filter stats ----------------------------------------------
    files_changed       INTEGER      NOT NULL DEFAULT 0,
    files_reviewed      INTEGER      NOT NULL DEFAULT 0,
    files_skipped       INTEGER      NOT NULL DEFAULT 0,

    -- Gatekeeper stats ---------------------------------------------------------
    findings_raw        INTEGER      NOT NULL DEFAULT 0,
    findings_posted     INTEGER      NOT NULL DEFAULT 0,
    findings_suppressed INTEGER      NOT NULL DEFAULT 0,
    sev_critical        INTEGER      NOT NULL DEFAULT 0,
    sev_high            INTEGER      NOT NULL DEFAULT 0,
    sev_medium          INTEGER      NOT NULL DEFAULT 0,
    sev_low             INTEGER      NOT NULL DEFAULT 0,
    sev_nit             INTEGER      NOT NULL DEFAULT 0,
    cat_security        INTEGER      NOT NULL DEFAULT 0,
    cat_bug             INTEGER      NOT NULL DEFAULT 0,
    cat_quality         INTEGER      NOT NULL DEFAULT 0,
    cat_performance     INTEGER      NOT NULL DEFAULT 0,
    review_event        TEXT,

    -- LLM economics ------------------------------------------------------------
    llm_provider        TEXT,
    llm_model           TEXT,
    llm_calls           INTEGER      NOT NULL DEFAULT 0,
    llm_errors          INTEGER      NOT NULL DEFAULT 0,
    prompt_tokens       INTEGER      NOT NULL DEFAULT 0,
    completion_tokens   INTEGER      NOT NULL DEFAULT 0,
    total_tokens        INTEGER      NOT NULL DEFAULT 0,
    llm_latency_ms      INTEGER      NOT NULL DEFAULT 0,

    -- Run outcome --------------------------------------------------------------
    total_latency_ms    INTEGER      NOT NULL DEFAULT 0,
    status              TEXT         NOT NULL DEFAULT 'ok',
    posted              BOOLEAN      NOT NULL DEFAULT false,
    review_url          TEXT,
    n8n_execution_id    TEXT,
    details             JSONB        NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_pr_reviews_repo_pr  ON review.pr_reviews (repo_full_name, pr_number);
CREATE INDEX IF NOT EXISTS idx_pr_reviews_created  ON review.pr_reviews (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pr_reviews_status   ON review.pr_reviews (status);
CREATE INDEX IF NOT EXISTS idx_pr_reviews_details  ON review.pr_reviews USING GIN (details);

-- Idempotency: GitHub retries deliveries. Same delivery id = same run.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pr_reviews_delivery
    ON review.pr_reviews (delivery_id) WHERE delivery_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- One row per captured workflow failure (written by the error-handler workflow).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review.error_log (
    id                  BIGSERIAL PRIMARY KEY,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
    workflow_id         TEXT,
    workflow_name       TEXT,
    execution_id        TEXT,
    execution_url       TEXT,
    execution_mode      TEXT,
    last_node           TEXT,
    error_name          TEXT,
    error_message       TEXT,
    error_description   TEXT,
    stack_trace         TEXT,
    retry_of            TEXT,
    fingerprint         TEXT,
    alert_channel       TEXT,
    raw                 JSONB        NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_error_log_created     ON review.error_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_error_log_workflow    ON review.error_log (workflow_name);
CREATE INDEX IF NOT EXISTS idx_error_log_fingerprint ON review.error_log (fingerprint);

-- -----------------------------------------------------------------------------
-- Reporting views - what you actually put on a dashboard / in a README badge.
-- -----------------------------------------------------------------------------

-- Daily throughput, cost proxy and defect density.
CREATE OR REPLACE VIEW review.v_daily_stats AS
SELECT
    date_trunc('day', created_at)::date            AS day,
    count(*)                                       AS runs,
    count(*) FILTER (WHERE status <> 'ok')         AS degraded_runs,
    sum(files_reviewed)                            AS files_reviewed,
    sum(findings_posted)                           AS findings_posted,
    sum(sev_critical + sev_high)                   AS blocking_findings,
    sum(total_tokens)                              AS total_tokens,
    round(avg(total_latency_ms))                   AS avg_latency_ms,
    round(
        sum(findings_posted)::numeric
        / NULLIF(sum(files_reviewed), 0), 2)       AS findings_per_file
FROM review.pr_reviews
GROUP BY 1
ORDER BY 1 DESC;

-- Which repositories generate the most risk.
CREATE OR REPLACE VIEW review.v_repo_risk AS
SELECT
    repo_full_name,
    count(DISTINCT pr_number)                      AS prs_reviewed,
    sum(sev_critical)                              AS critical,
    sum(sev_high)                                  AS high,
    sum(cat_security)                              AS security_findings,
    sum(cat_performance)                           AS perf_findings,
    max(created_at)                                AS last_reviewed_at
FROM review.pr_reviews
GROUP BY 1
ORDER BY critical DESC, high DESC;

-- Recent failures, newest first - the on-call view.
CREATE OR REPLACE VIEW review.v_recent_errors AS
SELECT created_at, workflow_name, last_node, error_name,
       left(error_message, 200) AS error_message, execution_url
FROM review.error_log
ORDER BY created_at DESC
LIMIT 200;
