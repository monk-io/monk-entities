import cli from "cli";
import http from "http";
import crypto from "crypto";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, ensureOwned, leaveAdopted, httpFailure, isAmbiguous, isRetryable, retry, OWNER_TAG } from "monkec/resilience";
import { request, field, listAll, lookFor, createOnce, findPending, clearPending, madeSince, malformed, FindCreated, PendingCreate } from "monkec/digitalocean";
import { listUnpaged, short } from "./gen-ai.ts";

/** One row of an evaluation dataset. */
export interface EvaluationRow {
    /** @description The prompt sent to the agent */
    query: string;
    /** @description The answer expected (the ground truth), for metrics such as Ground truth faithfulness */
    expected_response?: string;
}

export interface EvaluationTestCaseDefinition {
    /** @description Test case name, unique in the account */
    name: string;
    /** @description Test case description */
    test_case_description?: string;
    /** @description UUID of the workspace the test case belongs to (DigitalOcean requires one); can't change */
    workspace_uuid: string;
    /** @description Metrics to score, by name or UUID (`monk do <instance>/metrics` lists them) */
    metrics: string[];
    /** @description The metric that decides whether a run passes, by name or UUID; it is scored too */
    star_metric: string;
    /** @description Pass threshold of the star metric, 0 to 100, for a percentage metric */
    success_threshold_pct?: number;
    /** @description Pass threshold of the star metric, for a number metric */
    success_threshold?: number;
    /**
     * @description The dataset, row by row: uploaded as a CSV file and
     * registered as an evaluation dataset; changed rows make a new dataset
     */
    rows?: EvaluationRow[];
    /** @description UUID of an existing evaluation dataset to use instead of rows; never deleted */
    dataset_uuid?: string;
    /**
     * @description Use a test case someone else made (same name), as it is:
     * never changed, and left in place on delete
     */
    adopt?: boolean;
}

export interface EvaluationTestCaseState extends PendingCreate {
    /** @description Test case UUID */
    id?: string;
    /** @description Test case name */
    name?: string;
    /** @description Test case version; DigitalOcean adds one when the metrics or dataset change */
    version?: number;
    /** @description Workspace UUID the test case was made in */
    workspace_uuid?: string;
    /** @description UUID of the dataset the test case uses */
    dataset_uuid?: string;
    /** @description Name of that dataset */
    dataset_name?: string;
    /** @description Whether the entity made that dataset from rows (then it deletes it) */
    dataset_made?: boolean;
    /** @description Digest of the rows the dataset was made from */
    rows_digest?: string;
    /** @description Digest of the description, metrics and star metric last sent */
    sent_digest?: string;
    /** @description Whether it was adopted (adopt: true): someone else's, not changed, and left in place on delete */
    existing?: boolean;
    /** @description When a test case create whose answer was lost was sent (ms), until it is found */
    create_sent?: number;
    /** @description Digest of what that create sent, recorded when it is found */
    pending_digest?: string;
    /** @description When a dataset create whose answer was lost was sent (ms), until it is found */
    dataset_create_sent?: number;
    /** @description Rows digest of that dataset create */
    dataset_pending_digest?: string;
    /** @description Name of the dataset that create sent, which it is looked for by */
    dataset_pending_name?: string;
}

const GENAI = "/v2/gen-ai";
const CASES = `${GENAI}/evaluation_test_cases`;
const DATASETS = `${GENAI}/evaluation_datasets`;
const RUNS = `${GENAI}/evaluation_runs`;
const METRICS = `${GENAI}/evaluation_metrics`;
const DONE = ["EVALUATION_RUN_SUCCESSFUL", "EVALUATION_RUN_PARTIALLY_SUCCESSFUL", "EVALUATION_RUN_FAILED", "EVALUATION_RUN_CANCELLED"];

// Ownership: a test case carries no tags, so its description carries the
// owner marker, `monk.io/owner=<path>` on its last line (after the
// definition's test_case_description).

/** The owner marker on the last line of a test case's description, if any. */
function ownerIn(description: unknown): string | undefined {
    if (typeof description !== "string") return undefined;
    const lines = description.trim().split("\n");
    const last = lines[lines.length - 1].trim();
    return last.startsWith(`${OWNER_TAG}=`) ? last.slice(OWNER_TAG.length + 1) : undefined;
}

/** A CSV field, quoted. */
function csvField(v: string): string {
    return `"${String(v).replace(/"/g, '""')}"`;
}

/** The rows as the CSV file DigitalOcean takes: a query column, and expected_response when any row has one. */
function toCsv(rows: readonly EvaluationRow[]): string {
    const truth = rows.some((r) => r.expected_response !== undefined && r.expected_response !== "");
    const lines: string[] = [truth ? "query,expected_response" : "query"];
    for (const r of rows) {
        if (!r || typeof r.query !== "string" || r.query.trim() === "") throw new Error("Every row needs a query");
        lines.push(truth ? `${csvField(r.query)},${csvField(r.expected_response ?? "")}` : csvField(r.query));
    }
    return lines.join("\n") + "\n";
}

/** The size of text in UTF-8 bytes. */
function utf8Size(text: string): number {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
        else n += 3;
    }
    return n;
}

/** An error the resilience helpers read, for the upload (which isn't a DigitalOcean API call). */
function uploadFailure(message: string, kind: "status" | "transport", status: number, body: string): Error {
    const err: any = new Error(message);
    err.name = "HttpError";
    err.kind = kind;
    err.status = status;
    err.method = "PUT";
    err.url = "(presigned upload URL)";
    err.body = body;
    err.headers = {};
    return err;
}

/**
 * Puts text at a presigned URL. The URL's query string is a signature, so
 * errors name only its host.
 */
function upload(url: string, text: string): void {
    const host = url.replace(/^https?:\/\//, "").split(/[/?]/)[0];
    retry(() => {
        const resp = http.put(url, { headers: { "Content-Type": "text/csv" }, body: text });
        if (!resp.statusCode) throw uploadFailure(`Uploading the dataset to ${host} failed: ${resp.error || "no response"}`, "transport", 0, "");
        if (resp.statusCode >= 400) {
            const code = /<Code>([^<]+)<\/Code>/.exec(resp.body || "")?.[1] ?? "";
            throw uploadFailure(`Uploading the dataset to ${host} failed: ${resp.statusCode} ${code}`.trim(), "status", resp.statusCode, "");
        }
    }, { attempts: 6, delayMs: 2000, maxDelayMs: 30000, when: (e) => isRetryable(e, "PUT"), what: `uploading the dataset to ${host}` });
}

/** The metric with name or UUID want, among metrics. */
function metricOf(metrics: any[], want: string): any {
    const w = String(want).trim().toLowerCase();
    const m = metrics.find((x: any) => (x.metric_uuid || "").toLowerCase() === w || (x.metric_name || "").toLowerCase() === w);
    if (!m) {
        const names = metrics.map((x: any) => x.metric_name).filter(Boolean).join(", ");
        throw new Error(`no evaluation metric ${want}; the metrics are: ${names}`);
    }
    return m;
}

/** A run's results in one line each: the star metric, then the run's other metrics. */
function metricLine(r: any): string {
    const v = r.number_value !== undefined ? r.number_value : (r.string_value ?? "");
    const err = r.error_description ? ` (${r.error_description})` : "";
    return `${r.metric_name ?? r.metric_uuid}: ${v}${err}`;
}

/**
 * The evaluation runs of test case id. Right after a run finished,
 * DigitalOcean answered this list 404 "failed to find evaluation test case
 * by uuid" for a test case that exists, and 200 again later (seen live), so
 * a 404 is asked again for a while before it counts.
 */
function caseRuns(id: string): any[] {
    return retry(() => listUnpaged(`${CASES}/${id}/evaluation_runs`, "evaluation_runs"), {
        attempts: 5,
        delayMs: 3000,
        when: (e) => httpFailure(e)?.status === 404,
        what: `listing the runs of evaluation test case ${id}`,
    });
}

/**
 * An evaluation test case on DigitalOcean's Agent Platform: a dataset of
 * prompts (with the answers expected), the metrics to score an agent's
 * answers with, and a star metric with a threshold that decides whether a
 * run passes. The rows are given in the definition; the entity uploads them
 * as a CSV file and registers it as an evaluation dataset.
 *
 * Evaluation runs are started with the run action, against one or more
 * agents; each bills the inference tokens its prompts use.
 *
 * DigitalOcean's API can't delete an evaluation test case: delete leaves it
 * in place, says so, and deletes the dataset the entity made. Once its
 * workspace is deleted, the test case can't be seen in the control panel or
 * moved (seen live); only DigitalOcean support can remove it. The test
 * case's description carries the owner marker, so a later create from the
 * same instance takes the one an earlier delete left over and gives it a
 * new dataset. Someone else's test case with the same name is refused,
 * unless adopt: true; then it is used as it is: never changed, and left in
 * place on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.id` - Test case UUID
 * - `state.dataset_uuid` - Dataset UUID
 */
export class EvaluationTestCase extends MonkEntity<EvaluationTestCaseDefinition, EvaluationTestCaseState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null && this.state.dataset_create_sent == null;
    }

    /** The test cases with the definition's name. */
    private byName(): any[] {
        const name = this.definition.name;
        return listUnpaged(CASES, "evaluation_test_cases").filter((c: any) => c.name === name && !c.archived_at);
    }

    /** How createOnce and findPending find the test case a create made: by its name, made since the create was sent. */
    private lookup(): FindCreated<any> {
        return { find: () => this.byName(), owned: (c, sentAt) => madeSince(c.created_at, sentAt) };
    }

    /** The test case with this UUID, from the list (a GET of one answers 405, seen live), or nothing. */
    private current(id: string): any {
        return listUnpaged(CASES, "evaluation_test_cases").find((c: any) => c.test_case_uuid === id);
    }

    /** The metric UUIDs to send and the star metric, from the definition. */
    private metricSettings(): { uuids: string[]; star: any } {
        const d = this.definition;
        if (!d.star_metric) throw new Error("star_metric must name a metric");
        if (d.success_threshold_pct !== undefined && (d.success_threshold_pct < 0 || d.success_threshold_pct > 100)) {
            throw new Error("success_threshold_pct must be between 0 and 100");
        }
        const all = listAll(METRICS, "metrics");
        const uuids: string[] = [];
        for (const m of d.metrics ?? []) {
            const u = metricOf(all, m).metric_uuid;
            if (!uuids.includes(u)) uuids.push(u);
        }
        const s = metricOf(all, d.star_metric);
        if (!uuids.includes(s.metric_uuid)) uuids.push(s.metric_uuid);
        const star: any = { metric_uuid: s.metric_uuid, name: s.metric_name };
        if (d.success_threshold_pct !== undefined) star.success_threshold_pct = d.success_threshold_pct;
        if (d.success_threshold !== undefined) star.success_threshold = d.success_threshold;
        return { uuids, star };
    }

    /** A digest of the settings an update sends (not the dataset or name, compared on their own). */
    private settingsDigest(m: { uuids: string[]; star: any }): string {
        return crypto.sha256(JSON.stringify([this.definition.test_case_description ?? "", m.uuids, m.star])).slice(0, 16);
    }

    /** The CSV of the rows, and its digest. */
    private rowsCsv(): { csv: string; sum: string } {
        const d = this.definition;
        if (d.dataset_uuid && d.rows?.length) throw new Error("Give rows or dataset_uuid, not both");
        if (!d.rows?.length) throw new Error("A test case needs rows (or a dataset_uuid)");
        const csv = toCsv(d.rows);
        return { csv, sum: crypto.sha256(csv).slice(0, 16) };
    }

    /** What the state keeps of a dataset create whose answer was lost, as createOnce reads it. */
    private datasetPending(): PendingCreate {
        return { create_sent: this.state.dataset_create_sent, pending_digest: this.state.dataset_pending_digest };
    }

    private keepDatasetPending(p: PendingCreate, name: string): void {
        this.state.dataset_create_sent = p.create_sent ?? undefined;
        this.state.dataset_pending_digest = p.pending_digest ?? undefined;
        this.state.dataset_pending_name = p.create_sent != null ? name : undefined;
    }

    /** The name the pending dataset create sent (state from before it was kept: the name its rows give). */
    private pendingDatasetName(): string | undefined {
        if (this.state.dataset_create_sent == null) return undefined;
        if (this.state.dataset_pending_name) return this.state.dataset_pending_name;
        return this.state.dataset_pending_digest ? this.datasetName(this.state.dataset_pending_digest) : undefined;
    }

    /**
     * Resolves a pending dataset create for rows that have changed since:
     * what it made is for the old rows, so it is deleted. Throws when the
     * listings can't answer (the pending create is kept).
     */
    private dropStalePending(name: string): void {
        const old = this.pendingDatasetName();
        if (!old || old === name) return;
        const found = findPending(this.datasetPending(), this.datasetLookup(old), { looks: 3, delayMs: 5000 });
        for (const lost of found) {
            this.deleteDataset(lost.dataset_uuid, lost.dataset_name);
            cli.output(`Deleted evaluation dataset ${lost.dataset_name}, which a create whose answer was lost made for rows that changed since`);
        }
        this.keepDatasetPending({}, name);
    }

    /** How a dataset create is found: by the name the rows give it, made since it was sent. */
    private datasetLookup(name: string): FindCreated<any> {
        return {
            find: () => listUnpaged(DATASETS, "evaluation_datasets").filter((x: any) => x.dataset_name === name),
            owned: (x, sentAt) => madeSince(x.created_at, sentAt),
        };
    }

    /** The name of the dataset made from rows with digest sum. */
    private datasetName(sum: string): string {
        return `${this.definition.name}-${sum.slice(0, 8)}`;
    }

    /**
     * Uploads the rows and registers them as a dataset: its UUID and name,
     * or nothing while a create whose answer was lost is unresolved (an
     * update looks for it again).
     */
    private makeDataset(csv: string, sum: string): { uuid: string; name: string } | undefined {
        const name = this.datasetName(sum);
        this.dropStalePending(name);
        const pending = this.datasetPending();
        const fileName = `${name}.csv`.replace(/[^A-Za-z0-9._-]/g, "-");
        const size = utf8Size(csv);
        const made = createOnce(pending, {
            what: `evaluation dataset ${name}`,
            ...this.datasetLookup(name),
            // A dataset is the entity's own file; one with the same name is never reused.
            adopt: false,
            post: () => {
                const path = `${DATASETS}/file_upload_presigned_urls`;
                // The presigned URL (a short-lived signed credential)
                // exists only in the answer: one whose answer is lost is
                // asked for again, as is one for a create sent again (it
                // makes no resource on DigitalOcean). test/faults.snap
                // accepts these as DUPLICATE for that reason.
                const resp = retry(() => request("POST", path, { files: [{ file_name: fileName, file_size: String(size) }] }), {
                    attempts: 3, delayMs: 2000, when: (e) => isAmbiguous(e), what: `DigitalOcean POST ${path}`,
                });
                const up = Array.isArray(resp?.uploads) ? resp.uploads[0] : undefined;
                if (!up?.presigned_url || !up?.object_key) throw malformed("POST", path, resp, "without an upload URL");
                upload(up.presigned_url, csv);
                const body = {
                    name,
                    file_upload_dataset: { original_file_name: fileName, stored_object_key: up.object_key, size_in_bytes: String(size) },
                };
                const r = request("POST", DATASETS, body);
                if (!r?.evaluation_dataset_uuid) throw malformed("POST", DATASETS, r, `without "evaluation_dataset_uuid"`);
                return { dataset_uuid: r.evaluation_dataset_uuid, dataset_name: name };
            },
            digest: sum,
        });
        this.keepDatasetPending(pending, name);
        if (made.pending) return undefined;
        return { uuid: made.resource.dataset_uuid, name: made.resource.dataset_name || name };
    }

    /** Deletes a dataset the entity made, if it is there. */
    private deleteDataset(uuid: string, name?: string): void {
        const gone = !deleteIfExists(() => request("DELETE", `${DATASETS}/${uuid}`));
        cli.output(gone ? `Evaluation dataset ${name ?? uuid} not found (already deleted)` : `Deleted evaluation dataset ${name ?? uuid}`);
    }

    /** Deletes a dataset just made for a request that then failed; a failure is said, not thrown (the request's is). */
    private dropNew(ds: { uuid: string; name: string }): void {
        try {
            this.deleteDataset(ds.uuid, ds.name);
        } catch (e) {
            cli.output(`Deleting evaluation dataset ${ds.name} (${ds.uuid}) failed (${(e as Error).message}); delete it in the control panel`);
        }
    }

    private record(c: any): void {
        this.state.id = c.test_case_uuid;
        this.state.name = c.name;
        if (typeof c.version === "number") this.state.version = c.version;
    }

    /**
     * The test case's own description: the definition's, with the owner
     * marker on its last line (test cases carry no tags).
     */
    private describe(): string {
        const marker = `${OWNER_TAG}=${this.path}`;
        const d = this.definition.test_case_description;
        return d ? `${d}\n\n${marker}` : marker;
    }

    override create(): void {
        const d = this.definition;
        if (!d.name) throw new Error("A test case needs a name");
        if (!d.workspace_uuid) throw new Error("A test case needs a workspace_uuid (DigitalOcean requires one)");
        let pending = false;
        const { resource, existing, created } = ensureOwned<any>({
            what: `evaluation test case ${d.name}`,
            // While a create whose answer was lost is unresolved, createOnce
            // looks for what it made (by name, made since it was sent).
            find: () => (this.state.create_sent == null && !this.state.id ? this.byName()[0] : undefined),
            create: () => {
                const made = this.make();
                pending = made === undefined;
                return made ?? {};
            },
            owner: this.path,
            ownerOf: (c) => ownerIn(c.description),
            adopt: d.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        if (pending) return; // an update or the readiness check looks for it
        if (created) {
            if (!this.state.id) this.record(resource);
            return;
        }
        if (existing) {
            this.record(resource);
            this.state.existing = existing;
            this.state.dataset_uuid = resource.dataset_uuid;
            this.state.dataset_name = resource.dataset_name;
            cli.output(`Evaluation test case ${d.name} is used as it is, and left in place on delete`);
            return;
        }
        // This entity's own (its marker), found: left by an earlier delete,
        // as DigitalOcean's API can't delete a test case.
        if (resource.workspace_uuid !== d.workspace_uuid) {
            throw new Error(`Evaluation test case ${resource.name} (${resource.test_case_uuid}) is in workspace ${resource.workspace_uuid}, ` +
                "and a test case's workspace can't change; give it a new name to make a new one");
        }
        this.record(resource);
        this.state.existing = undefined;
        this.state.workspace_uuid = resource.workspace_uuid;
        this.state.dataset_uuid = undefined;
        this.state.dataset_name = undefined;
        this.state.dataset_made = undefined;
        this.state.rows_digest = undefined;
        this.state.sent_digest = undefined;
        cli.output(`Evaluation test case ${d.name} exists already (an earlier delete leaves the test case, as DigitalOcean's API ` +
            "can't delete one); it is taken over and given a new dataset");
        this.update();
    }

    /**
     * Makes the dataset and the test case: what createOnce made, or nothing
     * while a create whose answer was lost is unresolved.
     */
    private make(): any {
        const d = this.definition;
        // Checked before anything is made: a failure after the dataset is
        // made would leave it behind.
        const m = this.metricSettings();
        let dataset: { uuid: string; name: string } | undefined;
        let madeNow = false;
        if (d.dataset_uuid) {
            if (d.rows?.length) throw new Error("Give rows or dataset_uuid, not both");
            dataset = { uuid: d.dataset_uuid, name: d.dataset_uuid };
        } else {
            const { csv, sum } = this.rowsCsv();
            if (this.state.dataset_made && this.state.rows_digest === sum && this.state.dataset_uuid) {
                dataset = { uuid: this.state.dataset_uuid, name: this.state.dataset_name || this.state.dataset_uuid };
            } else {
                dataset = this.makeDataset(csv, sum);
                if (!dataset) return undefined; // an update looks for it again
                madeNow = true;
                this.state.dataset_made = true;
                this.state.rows_digest = sum;
            }
        }
        this.state.dataset_uuid = dataset.uuid;
        this.state.dataset_name = dataset.name;
        if (d.dataset_uuid) {
            this.state.dataset_made = undefined;
            this.state.rows_digest = undefined;
        }
        const body: any = {
            name: d.name,
            workspace_uuid: d.workspace_uuid,
            dataset_uuid: dataset.uuid,
            metrics: m.uuids,
            star_metric: m.star,
        };
        body.description = this.describe();
        let made;
        try {
            made = createOnce(this.state, {
                what: `evaluation test case ${d.name}`,
                ...this.lookup(),
                // Looked for above, before the dataset was made.
                adopt: false,
                post: () => {
                    const r = request("POST", CASES, body);
                    if (!r?.test_case_uuid) throw malformed("POST", CASES, r, `without "test_case_uuid"`);
                    return { test_case_uuid: r.test_case_uuid, name: d.name, version: 1 };
                },
                digest: this.settingsDigest(m),
            });
        } catch (e) {
            // A failing step keeps no state: the dataset made for it would be lost.
            if (madeNow) this.dropNew(dataset);
            throw e;
        }
        if (made.pending) return undefined; // the readiness check looks for it
        this.record(made.resource);
        this.state.workspace_uuid = d.workspace_uuid;
        this.state.existing = undefined;
        this.state.sent_digest = made.digest;
        cli.output(`Created evaluation test case ${d.name} (${this.state.id}) with dataset ${dataset.name}`);
        return made.resource;
    }

    override update(): void {
        if (!this.state.id) {
            this.create();
            return;
        }
        const d = this.definition;
        if (leaveAdopted(this.state.existing, `evaluation test case ${this.state.name}`, "update")) return;
        if (this.state.workspace_uuid && d.workspace_uuid !== this.state.workspace_uuid) {
            throw new Error(`A test case's workspace can't change (it is ${this.state.workspace_uuid}); ` +
                "give it a new name to make a new one (DigitalOcean's API can't delete the old one)");
        }
        const current = this.current(this.state.id);
        if (!current) {
            cli.output(`Evaluation test case ${this.state.name} is gone (deleted outside Monk); creating it again`);
            this.state.id = undefined;
            this.state.sent_digest = undefined;
            this.state.version = undefined;
            clearPending(this.state);
            this.create();
            return;
        }
        this.record(current);
        const m = this.metricSettings();
        const sum = this.settingsDigest(m);

        // The dataset: one given, the one made from the same rows, or a new one.
        let next: { uuid: string; name: string } | undefined;
        let madeNow = false;
        let rowsSum: string | undefined;
        if (d.dataset_uuid) {
            if (d.rows?.length) throw new Error("Give rows or dataset_uuid, not both");
            if (d.dataset_uuid !== this.state.dataset_uuid) next = { uuid: d.dataset_uuid, name: d.dataset_uuid };
        } else {
            const { csv, sum: rs } = this.rowsCsv();
            rowsSum = rs;
            if (!(this.state.dataset_made && this.state.rows_digest === rs && this.state.dataset_uuid)) {
                next = this.makeDataset(csv, rs);
                if (!next) return; // an update looks for it again
                madeNow = true;
            }
        }
        if (!next && sum === this.state.sent_digest && current.name === d.name) {
            cli.output(`Evaluation test case ${d.name} is up to date`);
            return;
        }
        const path = `${CASES}/${this.state.id}`;
        const body: any = {
            test_case_uuid: this.state.id,
            name: d.name,
            description: this.describe(),
            metrics: { metric_uuids: m.uuids },
            star_metric: m.star,
        };
        if (next) body.dataset_uuid = next.uuid;
        let r: any;
        try {
            r = request("PUT", path, body);
        } catch (e) {
            if (next && madeNow) this.dropNew(next);
            throw e;
        }
        if (typeof r?.version === "number") this.state.version = r.version;
        this.state.name = d.name;
        this.state.sent_digest = sum;
        if (next) {
            const old = this.state.dataset_made && this.state.dataset_uuid ? { uuid: this.state.dataset_uuid, name: this.state.dataset_name } : undefined;
            this.state.dataset_uuid = next.uuid;
            this.state.dataset_name = next.name;
            this.state.dataset_made = madeNow ? true : undefined;
            this.state.rows_digest = madeNow ? rowsSum : undefined;
            cli.output(`Evaluation test case ${d.name} now uses dataset ${next.name}`);
            if (old && old.uuid !== next.uuid) this.deleteDataset(old.uuid, old.name);
        }
        cli.output(`Updated evaluation test case ${d.name} (version ${this.state.version ?? "?"})`);
    }

    override delete(): void {
        // A dataset a create whose answer was lost made, looked for a while.
        const name = this.pendingDatasetName();
        if (name) {
            const pending = this.datasetPending();
            for (const lost of findPending(pending, this.datasetLookup(name), { looks: 9, delayMs: 10000 })) {
                if (lost.dataset_uuid !== this.state.dataset_uuid) this.deleteDataset(lost.dataset_uuid, lost.dataset_name);
            }
        }
        this.state.dataset_create_sent = undefined;
        this.state.dataset_pending_digest = undefined;
        this.state.dataset_pending_name = undefined;
        // A test case a create whose answer was lost made can't be deleted either: it is named.
        const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        clearPending(this.state);
        if (!this.state.id && lost.length > 0) this.record(lost[0]);
        const left = lost.filter((c: any) => c.test_case_uuid !== this.state.id);
        if (this.state.dataset_made && this.state.dataset_uuid) this.deleteDataset(this.state.dataset_uuid, this.state.dataset_name);
        if (!this.state.id) {
            cli.output("No evaluation test case to delete");
        } else if (this.state.existing) {
            leaveAdopted(true, `evaluation test case ${this.state.name}`, "delete");
        } else {
            cli.output(`Evaluation test case ${this.state.name} (${this.state.id}) is left in place: DigitalOcean's API ` +
                "can't delete evaluation test cases, and once its workspace is deleted the control panel doesn't show it " +
                "either (only DigitalOcean support can remove it); a create with the same name in the same workspace takes it over again");
        }
        for (const c of left) {
            cli.output(`Evaluation test case ${c.name} (${c.test_case_uuid}), which a create whose answer was lost made, is left in place too`);
        }
        this.state.id = undefined;
        this.state.name = undefined;
        this.state.version = undefined;
        this.state.workspace_uuid = undefined;
        this.state.dataset_uuid = undefined;
        this.state.dataset_name = undefined;
        this.state.dataset_made = undefined;
        this.state.rows_digest = undefined;
        this.state.sent_digest = undefined;
        this.state.existing = undefined;
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Evaluation test case ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.workspace_uuid = this.definition.workspace_uuid;
            this.state.existing = undefined;
            this.state.sent_digest = this.state.pending_digest;
            clearPending(this.state);
        }
        if (!this.state.id) {
            if (this.state.dataset_create_sent != null) {
                cli.output(`The dataset of evaluation test case ${this.definition.name} isn't confirmed yet; an update finishes the test case`);
            }
            return false;
        }
        if (!this.current(this.state.id)) throw new Error(`evaluation test case ${this.state.id} not found`);
        return true;
    }

    private requireId(): string {
        if (!this.state.id) throw new Error("No evaluation test case yet");
        return this.state.id;
    }

    /** Shows the test case */
    @action()
    get(_args?: Args): void {
        const c = this.current(this.requireId());
        if (!c) throw new Error(`evaluation test case ${this.state.id} not found`);
        const out: any = {};
        for (const [k, v] of Object.entries(c)) {
            if (/email|user_id/.test(k)) continue;
            out[k] = k === "metrics" && Array.isArray(v) ? v.map((x: any) => x.metric_name || x.metric_uuid) : v;
        }
        cli.output(JSON.stringify(out, null, 2));
    }

    /** Starts an evaluation run: --agent_uuids=<uuid,...> or --agent_deployment_names=<name,...>, --run_name=<name> */
    @action()
    run(args?: Args): void {
        const id = this.requireId();
        const list = (v: unknown) => String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const agents = list(args?.agent_uuids ?? args?._?.[0]);
        const deployments = list(args?.agent_deployment_names);
        if (agents.length === 0 && deployments.length === 0) {
            throw new Error("Usage: monk do <test case>/run --agent_uuids=<uuid,...> (or --agent_deployment_names=<name,...>) [--run_name=<name>]");
        }
        const body: any = { test_case_uuid: id, run_name: String(args?.run_name || `${this.state.name}-${Date.now()}`) };
        if (agents.length > 0) body.agent_uuids = agents;
        if (deployments.length > 0) body.agent_deployment_names = deployments;
        let runs: string[];
        try {
            const r = request("POST", RUNS, body);
            runs = Array.isArray(r?.evaluation_run_uuids) ? r.evaluation_run_uuids : [];
            if (runs.length === 0) throw malformed("POST", RUNS, r, `without "evaluation_run_uuids"`);
        } catch (e) {
            // A run whose answer was lost may have started: it is found by
            // its run name (unique to this request), so it isn't started twice.
            if (!isAmbiguous(e) && httpFailure(e)?.kind !== "malformed") throw e;
            const found = lookFor(() => {
                const mine = caseRuns(id).filter((x: any) => x.run_name === body.run_name);
                return mine.length > 0 ? mine : undefined;
            }, 3, 5000);
            if (!found) throw e;
            runs = found.map((x: any) => x.evaluation_run_uuid);
        }
        for (const u of runs) cli.output(`Started evaluation run ${u}`);
        cli.output("It bills the inference tokens its prompts use; `results --run=<uuid> --wait=600` waits for it and shows what it scored");
    }

    /** Lists the test case's evaluation runs */
    @action()
    runs(_args?: Args): void {
        const list = caseRuns(this.requireId());
        if (list.length === 0) cli.output("No evaluation runs");
        for (const r of list) {
            const star = r.star_metric_result ? ` | ${metricLine(r.star_metric_result)}` : "";
            const pass = r.pass_status === undefined ? "" : r.pass_status ? " | passed" : " | failed";
            cli.output(`${r.evaluation_run_uuid} | ${r.run_name ?? ""} | ${r.agent_name ?? r.agent_uuid ?? ""} | ${short(r.status, "EVALUATION_RUN_") ?? "?"}${pass}${star}`);
        }
    }

    /** Shows a run's results: --run=<uuid> (default: the latest run), --wait=<seconds> to wait for it to finish */
    @action()
    results(args?: Args): void {
        const id = this.requireId();
        let run = String(args?.run ?? args?._?.[0] ?? "");
        if (!run) {
            const list = caseRuns(id);
            const latest = [...list].sort((a, b) => String(b.queued_at ?? "").localeCompare(String(a.queued_at ?? "")))[0];
            if (!latest) throw new Error("No evaluation runs; start one with run --agent_uuids=<uuid>");
            run = latest.evaluation_run_uuid;
        }
        const path = `${RUNS}/${run}`;
        const wait = Math.max(0, Number(args?.wait ?? 0) || 0);
        let r = field(request("GET", path), "evaluation_run", "GET", path);
        for (let i = 0; i < Math.ceil(wait / 10) && !DONE.includes(r.status); i++) {
            cli.output(`Evaluation run ${run} is ${short(r.status, "EVALUATION_RUN_") ?? "queued"}`);
            sleep(10000);
            r = field(request("GET", path), "evaluation_run", "GET", path);
        }
        const pass = r.pass_status === undefined ? "" : r.pass_status ? ", passed" : ", failed";
        cli.output(`Evaluation run ${run} (${r.run_name ?? ""}) against ${r.agent_name ?? r.agent_uuid ?? "?"}: ${short(r.status, "EVALUATION_RUN_") ?? "?"}${pass}`);
        if (r.error_description) cli.output(`  error: ${r.error_description}`);
        if (r.star_metric_result) cli.output(`  star metric ${metricLine(r.star_metric_result)}`);
        for (const x of r.run_level_metric_results ?? []) cli.output(`  ${metricLine(x)}`);
        if (!DONE.includes(r.status)) {
            cli.output(wait > 0 ? `Not finished after ${wait}s; ask again later` : "Not finished yet; --wait=<seconds> waits for it");
            return;
        }
        const prompts = listAll(`${RUNS}/${run}/results`, "prompts");
        for (const p of prompts) {
            cli.output(`Prompt ${p.prompt_id ?? "?"}: ${p.input ?? ""}`);
            cli.output(`  answer: ${String(p.output ?? "").slice(0, 300)}`);
            if (p.ground_truth) cli.output(`  expected: ${p.ground_truth}`);
            for (const x of p.prompt_level_metric_results ?? []) cli.output(`  ${metricLine(x)}`);
        }
    }

    /** Lists the metrics a test case can score (name, uuid, value type) */
    @action()
    metrics(_args?: Args): void {
        for (const m of listAll(METRICS, "metrics")) {
            cli.output(`${m.metric_name} | ${m.metric_uuid} | ${short(m.metric_value_type, "METRIC_VALUE_TYPE_") ?? ""}`);
        }
    }
}
