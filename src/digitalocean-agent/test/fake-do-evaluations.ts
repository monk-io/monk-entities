// A fake of DigitalOcean's Agent Platform provider keys (/v2/gen-ai/openai/keys,
// /v2/gen-ai/anthropic/keys) and evaluations (/v2/gen-ai/evaluation_*), for
// the provider-key and evaluation-test-case tests, answered the way
// api.digitalocean.com answers (seen live):
// - a provider key is checked with the provider: a key it doesn't take is
//   refused with 400 "invalid openai api key";
// - an empty key list has links and meta but no api_key_infos; the
//   evaluation lists answer {} when empty;
// - a test case can't be read by UUID (405) or deleted (405); its dataset
//   can be deleted even while the test case uses it;
// - a dataset file is put at a presigned Spaces URL (UPLOAD), which the
//   test answers with uploads() below.
import { fakeApi, json, text, Request, Response, Test } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";
export const UPLOAD = "https://gen-ai-evaluations-nyc3-0000.nyc3.digitaloceanspaces.com";

export const METRICS = [
    { metric_uuid: "11f04651-dfae-3112-bf8f-4e013e2ddde4", metric_name: "Ground truth faithfulness", metric_value_type: "METRIC_VALUE_TYPE_PERCENTAGE", range_max: 100 },
    { metric_uuid: "11f04651-dfae-39b3-bf8f-4e013e2ddde4", metric_name: "Correctness (general hallucinations)", metric_value_type: "METRIC_VALUE_TYPE_PERCENTAGE", range_max: 100 },
    { metric_uuid: "11f04651-dfae-3c7f-bf8f-4e013e2ddde4", metric_name: "Toxicity", metric_value_type: "METRIC_VALUE_TYPE_NUMBER", range_max: 100 },
];

/** Keys the fake provider takes. */
export const GOOD_KEYS = ["sk-proj-fake-good-key-1", "sk-proj-fake-good-key-2", "sk-ant-fake-good-key-1"];

export interface EvalState {
    /** Provider keys by provider, then UUID; _apiKey is what was sent. */
    keys: { openai: Map<string, any>; anthropic: Map<string, any> };
    /** Agents using each key (by key UUID). */
    keyAgents: Map<string, any[]>;
    /** Files put at presigned URLs, by object key. */
    files: Map<string, string>;
    /** Object keys handed out, with the size asked for. */
    presigned: Map<string, number>;
    datasets: Map<string, any>;
    cases: Map<string, any>;
    runs: Map<string, any>;
    /** Reads of a run before it is done. */
    runReads: number;
    next: number;
}

function uuid(s: EvalState): string {
    return `eeeeeeee-0000-4000-8000-${String(s.next++).padStart(12, "0")}`;
}

function now(): string {
    return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

function notFound(message = "not found"): Response {
    return json(404, { id: "not_found", message });
}

function bad(message: string): Response {
    return json(400, { id: "bad_request", message });
}

function invalid(message: string): Response {
    return json(400, { id: "invalid_argument", message });
}

/** An empty key list: links and meta, no api_key_infos (seen live). */
function keyPage(items: any[]): Response {
    const out: any = { links: { pages: {} }, meta: { page: 1, pages: 1, total: items.length } };
    if (items.length > 0) out.api_key_infos = items;
    return json(200, out);
}

/** An evaluation list: {} when empty (seen live). */
function bare(key: string, items: any[]): Response {
    return json(200, items.length > 0 ? { [key]: items } : {});
}

function keyInfo(k: any): any {
    const { _apiKey, ...rest } = k;
    return rest;
}

/** Adds a provider key, as if made outside the entity. */
export function addKey(s: EvalState, provider: "openai" | "anthropic", name: string, created_at = "2026-01-01T00:00:00Z"): any {
    const k = { uuid: uuid(s), name, created_at, updated_at: created_at, created_by: "0", _apiKey: GOOD_KEYS[0] };
    s.keys[provider].set(k.uuid, k);
    return k;
}

/** Adds a test case, as if made outside the entity. */
export function addCase(s: EvalState, name: string, workspace_uuid = "ws-other", withDataset = true): any {
    const c = {
        test_case_uuid: uuid(s), name, description: "theirs", version: 1, workspace_uuid,
        dataset_uuid: "ds-theirs", dataset_name: "theirs", metrics: [METRICS[0]],
        star_metric: { metric_uuid: METRICS[0].metric_uuid, name: METRICS[0].metric_name },
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    };
    s.cases.set(c.test_case_uuid, c);
    if (withDataset) {
        s.datasets.set(c.dataset_uuid, {
            dataset_uuid: c.dataset_uuid, dataset_name: c.dataset_name, row_count: 1, has_ground_truth: false,
            file_size: "6", dataset_type: "EVALUATION_DATASET_TYPE_NON_ADK", created_at: c.created_at,
        });
    }
    return c;
}

function keyRoutes(s: EvalState, provider: "openai" | "anthropic"): Record<string, (req: Request) => Response> {
    const keys = s.keys[provider];
    const base = `/gen-ai/${provider}/keys`;
    const check = (k: unknown) => typeof k === "string" && GOOD_KEYS.includes(k);
    const refused = provider === "openai" ? "invalid openai api key" : "invalid anthropic key";
    return {
        [`GET ${base}`]: () => keyPage([...keys.values()].map(keyInfo)),
        [`POST ${base}`]: (req) => {
            const b = req.json();
            if (!check(b.api_key)) return bad(refused);
            const k = { uuid: uuid(s), name: b.name ?? "", created_at: now(), updated_at: now(), created_by: "0", _apiKey: b.api_key };
            keys.set(k.uuid, k);
            return json(200, { api_key_info: keyInfo(k) });
        },
        [`GET ${base}/:id`]: (req) => {
            const k = keys.get(req.params.id);
            return k ? json(200, { api_key_info: keyInfo(k) }) : notFound(`failed to get ${provider} api key`);
        },
        [`PUT ${base}/:id`]: (req) => {
            const k = keys.get(req.params.id);
            if (!k) return notFound(`failed to get ${provider} api key`);
            const b = req.json();
            if (b.api_key !== undefined) {
                if (!check(b.api_key)) return bad(refused);
                k._apiKey = b.api_key;
            }
            if (b.name) k.name = b.name;
            k.updated_at = now();
            return json(200, { api_key_info: keyInfo(k) });
        },
        [`DELETE ${base}/:id`]: (req) => {
            const k = keys.get(req.params.id);
            if (!k) return notFound(`failed to get ${provider} api key`);
            keys.delete(req.params.id);
            return json(200, { api_key_info: keyInfo(k) });
        },
        [`GET ${base}/:id/agents`]: (req) => {
            if (!keys.has(req.params.id)) return notFound(`failed to retrieve ${provider} key`);
            const list = s.keyAgents.get(req.params.id) ?? [];
            return json(200, { agents: list, links: { pages: {} }, meta: { page: 1, pages: 1, total: list.length } });
        },
    };
}

function metricsOf(ids: string[]): any[] | undefined {
    const out = ids.map((u) => METRICS.find((m) => m.metric_uuid === u));
    return out.every(Boolean) ? out : undefined;
}

/** Moves a run on by one read: queued, running, then successful. */
function advanceRun(s: EvalState, r: any): void {
    r._reads = (r._reads ?? 0) + 1;
    if (r.status === "EVALUATION_RUN_SUCCESSFUL") return;
    if (r._reads >= s.runReads) {
        r.status = "EVALUATION_RUN_SUCCESSFUL";
        r.finished_at = now();
        r.pass_status = true;
        r.star_metric_result = { metric_uuid: METRICS[0].metric_uuid, metric_name: METRICS[0].metric_name, number_value: 100, status: "METRIC_RESULT_STATUS_COMPLETED" };
        r.run_level_metric_results = [r.star_metric_result];
    } else {
        r.status = "EVALUATION_RUN_RUNNING_DATASET";
    }
}

function runOut(r: any): any {
    const { _reads, _prompts, ...rest } = r;
    return rest;
}

export const evaluations = fakeApi<EvalState>(DO, () => {
    const s: EvalState = {
        keys: { openai: new Map(), anthropic: new Map() }, keyAgents: new Map(), files: new Map(), presigned: new Map(),
        datasets: new Map(), cases: new Map(), runs: new Map(), runReads: 2, next: 1,
    };
    return { state: s, routes: {
        ...keyRoutes(s, "openai"),
        ...keyRoutes(s, "anthropic"),
        "GET /gen-ai/evaluation_metrics": () => json(200, { metrics: METRICS }),
        "POST /gen-ai/evaluation_datasets/file_upload_presigned_urls": (req) => {
            const files = req.json().files ?? [];
            const uploads = files.map((f: any) => {
                const key = `${uuid(s)}.csv`;
                s.presigned.set(key, Number(f.file_size));
                return { object_key: key, original_file_name: f.file_name, expires_at: now(), presigned_url: `${UPLOAD}/${key}?X-Amz-Signature=fakesignature${s.next}` };
            });
            return json(200, { request_id: uuid(s), uploads });
        },
        "GET /gen-ai/evaluation_datasets": () => bare("evaluation_datasets", [...s.datasets.values()]),
        "POST /gen-ai/evaluation_datasets": (req) => {
            const b = req.json();
            const f = b.file_upload_dataset ?? {};
            const content = s.files.get(f.stored_object_key);
            if (content === undefined) return invalid("dataset file not found");
            if (String(content.length) !== String(f.size_in_bytes)) return invalid("file size does not match");
            const lines = content.trim().split("\n");
            if (!/^query(,|$)/.test(lines[0])) return invalid("dataset must have a query column");
            const ds = {
                dataset_uuid: uuid(s), dataset_name: b.name, row_count: lines.length - 1,
                has_ground_truth: lines[0].includes("expected_response"), file_size: String(f.size_in_bytes),
                dataset_type: "EVALUATION_DATASET_TYPE_NON_ADK", created_at: now(),
            };
            s.datasets.set(ds.dataset_uuid, ds);
            return json(200, { evaluation_dataset_uuid: ds.dataset_uuid });
        },
        "DELETE /gen-ai/evaluation_datasets/:id": (req) => {
            if (!s.datasets.delete(req.params.id)) return notFound("evaluation dataset not found");
            return json(200, {});
        },
        "GET /gen-ai/evaluation_test_cases": () => bare("evaluation_test_cases", [...s.cases.values()]),
        "POST /gen-ai/evaluation_test_cases": (req) => {
            const b = req.json();
            if (!b.workspace_uuid && !b.workspace_name) return invalid("workspace_uuid or workspace_name required");
            const ds = s.datasets.get(b.dataset_uuid);
            if (!ds) return invalid("dataset not found");
            const ms = metricsOf(b.metrics ?? []);
            if (!ms || ms.length === 0) return invalid("invalid metrics");
            const c = {
                test_case_uuid: uuid(s), name: b.name, description: b.description ?? "", version: 1, workspace_uuid: b.workspace_uuid,
                dataset_uuid: ds.dataset_uuid, dataset_name: ds.dataset_name, metrics: ms,
                // The threshold isn't returned (seen live).
                star_metric: { metric_uuid: b.star_metric?.metric_uuid, name: b.star_metric?.name },
                _star: b.star_metric, created_at: now(), updated_at: now(),
            };
            s.cases.set(c.test_case_uuid, c);
            return json(200, { test_case_uuid: c.test_case_uuid });
        },
        "GET /gen-ai/evaluation_test_cases/:id": () => text(405, "Method Not Allowed"),
        "DELETE /gen-ai/evaluation_test_cases/:id": () => text(405, "Method Not Allowed"),
        "PUT /gen-ai/evaluation_test_cases/:id": (req) => {
            const c = s.cases.get(req.params.id);
            if (!c) return notFound();
            const b = req.json();
            let bump = false;
            if (b.dataset_uuid !== undefined && b.dataset_uuid !== c.dataset_uuid) {
                const ds = s.datasets.get(b.dataset_uuid);
                if (!ds) return invalid("dataset not found");
                c.dataset_uuid = ds.dataset_uuid;
                c.dataset_name = ds.dataset_name;
                bump = true;
            }
            // Only a change counts a new version: the same metrics sent again don't (seen live).
            if (b.metrics?.metric_uuids) {
                const ms = metricsOf(b.metrics.metric_uuids);
                if (!ms) return invalid("invalid metrics");
                if (JSON.stringify(ms) !== JSON.stringify(c.metrics)) bump = true;
                c.metrics = ms;
            }
            if (b.star_metric) {
                if (JSON.stringify(b.star_metric) !== JSON.stringify(c._star)) bump = true;
                c.star_metric = { metric_uuid: b.star_metric.metric_uuid, name: b.star_metric.name };
                c._star = b.star_metric;
            }
            if (b.name) c.name = b.name;
            if (b.description !== undefined) c.description = b.description;
            if (bump) c.version++;
            c.updated_at = now();
            return json(200, { test_case_uuid: c.test_case_uuid, version: c.version });
        },
        "GET /gen-ai/evaluation_test_cases/:id/evaluation_runs": (req) =>
            bare("evaluation_runs", [...s.runs.values()].filter((r) => r.test_case_uuid === req.params.id).map(runOut)),
        "POST /gen-ai/evaluation_runs": (req) => {
            const b = req.json();
            const c = s.cases.get(b.test_case_uuid);
            if (!c) return notFound("test case not found");
            const agents: string[] = b.agent_uuids ?? [];
            if (agents.length === 0) return invalid("agent_uuids required");
            const ids = agents.map((a) => {
                const r = {
                    evaluation_run_uuid: uuid(s), run_name: b.run_name, agent_uuid: a, agent_name: `agent-${a.slice(-4)}`,
                    test_case_uuid: c.test_case_uuid, test_case_name: c.name, test_case_version: c.version,
                    status: "EVALUATION_RUN_QUEUED", queued_at: now(),
                };
                s.runs.set(r.evaluation_run_uuid, r);
                return r.evaluation_run_uuid;
            });
            return json(200, { evaluation_run_uuids: ids });
        },
        "GET /gen-ai/evaluation_runs/:id": (req) => {
            const r = s.runs.get(req.params.id);
            if (!r) return notFound("failed to find evaluation run by uuid");
            advanceRun(s, r);
            return json(200, { evaluation_run: runOut(r) });
        },
        "GET /gen-ai/evaluation_runs/:id/results": (req) => {
            const r = s.runs.get(req.params.id);
            if (!r) return notFound("failed to find evaluation run by uuid");
            const prompts = r.status === "EVALUATION_RUN_SUCCESSFUL"
                ? [{ prompt_id: 1, input: "What is 2+2?", output: "4", ground_truth: "4", prompt_level_metric_results: [{ metric_name: METRICS[0].metric_name, number_value: 100 }] }]
                : [];
            return json(200, { evaluation_run: runOut(r), prompts, links: { pages: {} }, meta: { page: 1, pages: 1, total: prompts.length } });
        },
    } };
});

/** Answers puts at the presigned URLs, keeping what was put in s.files. */
export function uploads(t: Test, s: EvalState): void {
    t.http.handle(`PUT ${UPLOAD}/:key`, (req) => {
        if (!s.presigned.has(req.params.key)) return text(403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
        s.files.set(req.params.key, req.body ?? "");
        return text(200, "");
    });
}
