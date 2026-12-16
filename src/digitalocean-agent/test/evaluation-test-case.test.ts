// Tests for the evaluation-test-case entity, run by
// `monk entity test src/digitalocean-agent`, against the fake in
// fake-do-evaluations.ts.
import { test, expect, Test } from "monk/test";
import { EvaluationTestCase, EvaluationTestCaseDefinition } from "../evaluation-test-case.ts";
import { evaluations, uploads, addCase, METRICS, EvalState } from "./fake-do-evaluations.ts";
import { adoptionContract } from "../../monkec/test/adoption.ts";

function fake(t: Test) {
    t.provider("digitalocean", { token: "test-token" });
    const api = t.use(evaluations);
    uploads(t, api.state);
    return api;
}

const ROWS = [
    { query: "What is 2+2?", expected_response: "4" },
    { query: "What color is the sky on a clear day?", expected_response: "Blue" },
];

function testCase(t: Test, extra: Partial<EvaluationTestCaseDefinition> = {}) {
    return t.entity(EvaluationTestCase, {
        name: "qa-basics",
        test_case_description: "two easy questions",
        workspace_uuid: "ws-1",
        metrics: ["Correctness (general hallucinations)"],
        star_metric: "Ground truth faithfulness",
        success_threshold_pct: 50,
        rows: ROWS,
        ...extra,
    });
}

function cases(s: EvalState): any[] {
    return [...s.cases.values()];
}

function datasets(s: EvalState): any[] {
    return [...s.datasets.values()];
}

test("a test case goes through its lifecycle: dataset uploaded, run, results, changed, and left on delete", (t) => {
    const api = fake(t);
    const c = testCase(t);
    c.create();
    c.waitReady();
    expect(cases(api.state)).toHaveLength(1);
    const made = cases(api.state)[0];
    expect(c.state.id).toBe(made.test_case_uuid);
    expect(made.workspace_uuid).toBe("ws-1");
    // The star metric is scored too.
    expect(made.metrics.map((m: any) => m.metric_name)).toEqual(["Correctness (general hallucinations)", "Ground truth faithfulness"]);
    expect(made._star).toEqual({ metric_uuid: METRICS[0].metric_uuid, name: METRICS[0].metric_name, success_threshold_pct: 50 });
    expect(datasets(api.state)).toHaveLength(1);
    const ds = datasets(api.state)[0];
    expect(c.state.dataset_uuid).toBe(ds.dataset_uuid);
    expect(c.state.dataset_made).toBe(true);
    expect(ds.row_count).toBe(2);
    expect(ds.has_ground_truth).toBe(true);
    expect([...api.state.files.values()][0]).toBe('query,expected_response\n"What is 2+2?","4"\n"What color is the sky on a clear day?","Blue"\n');

    c.do("metrics");
    expect(c.output.join("\n")).toContain("Ground truth faithfulness | 11f04651-dfae-3112-bf8f-4e013e2ddde4 | percentage");
    c.do("run", { agent_uuids: "agent-0001" });
    const run = /Started evaluation run (\S+)/.exec(c.output.join("\n"))![1];
    c.do("runs");
    expect(c.output.join("\n")).toContain(run);
    c.do("results", { run, wait: "600" });
    expect(c.output.join("\n")).toContain("successful, passed");
    expect(c.output.join("\n")).toContain("star metric Ground truth faithfulness: 100");
    expect(c.output.join("\n")).toContain("Prompt 1: What is 2+2?");

    // The same definition: nothing is sent.
    c.update();
    expect(t.http.requests().filter((r) => r.startsWith("PUT") && r.includes("/evaluation_test_cases/"))).toHaveLength(0);

    // New rows: a new dataset, the old one deleted.
    c.redefine({ ...c.definition, rows: [...ROWS, { query: "What is the capital of France?", expected_response: "Paris" }] });
    c.update();
    expect(datasets(api.state)).toHaveLength(1);
    expect(datasets(api.state)[0].row_count).toBe(3);
    expect(made.dataset_uuid).toBe(datasets(api.state)[0].dataset_uuid);
    expect(c.state.dataset_uuid).toBe(made.dataset_uuid);
    expect(made.version).toBe(2);

    // A new description and metrics: sent in place.
    c.redefine({ ...c.definition, test_case_description: "three questions", metrics: ["Toxicity"], success_threshold_pct: 80 });
    c.update();
    expect(made.description.startsWith("three questions\n\nmonk.io/owner=")).toBe(true);
    expect(made.metrics.map((m: any) => m.metric_name)).toEqual(["Toxicity", "Ground truth faithfulness"]);
    expect(made._star.success_threshold_pct).toBe(80);
    expect(made.test_case_uuid).toBe(c.state.id);

    // Delete deletes the dataset, and says the test case is left.
    c.delete();
    expect(datasets(api.state)).toHaveLength(0);
    expect(cases(api.state)).toHaveLength(1);
    expect(c.output.join("\n")).toContain("is left in place: DigitalOcean's API can't delete evaluation test cases");
    expect(c.state.id ?? undefined).toBe(undefined);
});

const CASE: EvaluationTestCaseDefinition = {
    name: "qa-basics",
    workspace_uuid: "ws-1",
    metrics: ["Correctness (general hallucinations)"],
    star_metric: "Ground truth faithfulness",
    rows: ROWS,
};

let contractApi: { state: EvalState };

adoptionContract("an evaluation test case", {
    entity: EvaluationTestCase,
    definition: CASE,
    setup: (t) => { contractApi = fake(t); },
    foreign: (_t) => { addCase(contractApi.state, "qa-basics", "ws-1"); },
    exists: (_t) => cases(contractApi.state).some((c) => c.name === "qa-basics"),
    writes: (t) => t.http.requests().filter((r) => !r.startsWith("GET ")).length,
    loseCreate: (_t) => (contractApi as any).fault("POST /gen-ai/evaluation_test_cases", "lost", { times: 1 }),
});

test("an adopted test case is used, never changed, and left in place", (t) => {
    const api = fake(t);
    const theirs = addCase(api.state, "qa-basics");
    const c = testCase(t, { adopt: true });
    c.create();
    expect(c.state.existing).toBe(true);
    expect(c.state.id).toBe(theirs.test_case_uuid);
    // Nothing is uploaded for one used as it is: the only dataset is theirs.
    expect(datasets(api.state).map((x) => x.dataset_uuid)).toEqual([theirs.dataset_uuid]);
    c.redefine({ ...c.definition, test_case_description: "changed" });
    c.update();
    expect(theirs.description).toBe("theirs");
    expect(c.output.join("\n")).toContain("was adopted");
    c.delete();
    expect(c.output.join("\n")).toContain("evaluation test case qa-basics was adopted");
    expect(api.state.cases.has(theirs.test_case_uuid)).toBe(true);
});

test("a test case's workspace can't change", (t) => {
    fake(t);
    const c = testCase(t);
    c.create();
    c.redefine({ ...c.definition, workspace_uuid: "ws-2" });
    expect(() => c.update()).toThrow(/workspace can't change \(it is ws-1\)/);
}, { explore: false }); // checks an error message, which faults change

test("an unknown metric fails before anything is made", (t) => {
    const api = fake(t);
    expect(() => testCase(t, { star_metric: "Wit" }).create()).toThrow(/no evaluation metric Wit; the metrics are: Ground truth faithfulness/);
    expect(datasets(api.state)).toHaveLength(0);
    expect(cases(api.state)).toHaveLength(0);
}, { explore: false }); // checks an error message, which faults change

test("a test case DigitalOcean refuses leaves no dataset behind", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/evaluation_test_cases", 400, { body: JSON.stringify({ id: "invalid_argument", message: "workspace not found" }) });
    expect(() => testCase(t).create()).toThrow(/workspace not found/);
    expect(cases(api.state)).toHaveLength(0);
    expect(datasets(api.state)).toHaveLength(0);
}, { explore: false }); // the test makes its own fault

test("a test case with an existing dataset uses it, and never deletes it", (t) => {
    const api = fake(t);
    const first = testCase(t, { name: "maker" });
    first.create();
    const ds = first.state.dataset_uuid!;
    const c = testCase(t, { rows: undefined, dataset_uuid: ds });
    c.create();
    expect(cases(api.state).find((x) => x.name === "qa-basics").dataset_uuid).toBe(ds);
    expect(c.state.dataset_made ?? undefined).toBe(undefined);
    c.delete();
    expect(api.state.datasets.has(ds)).toBe(true);
}, { explore: false }); // the lifecycle test explores the same requests

test("a dataset deleted outside Monk counts as deleted", (t) => {
    const api = fake(t);
    const c = testCase(t);
    c.create();
    api.state.datasets.clear();
    c.delete();
    expect(c.output.join("\n")).toContain("not found (already deleted)");
    expect(c.state.dataset_uuid ?? undefined).toBe(undefined);
});

test("a test case create whose response is lost makes it once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/evaluation_test_cases", "lost", { times: 1 });
    const c = testCase(t);
    c.create();
    c.waitReady();
    expect(cases(api.state)).toHaveLength(1);
    expect(c.state.id).toBe(cases(api.state)[0].test_case_uuid);
    expect(c.state.existing ?? undefined).toBe(undefined);
    expect(datasets(api.state)).toHaveLength(1);
});

test("a dataset create whose response is lost makes it once", (t) => {
    const api = fake(t);
    api.fault("POST /gen-ai/evaluation_datasets", "lost", { times: 1 });
    const c = testCase(t);
    c.create();
    c.waitReady();
    expect(datasets(api.state)).toHaveLength(1);
    expect(c.state.dataset_uuid).toBe(datasets(api.state)[0].dataset_uuid);
    expect(cases(api.state)).toHaveLength(1);
});

test("a test case an earlier delete left behind is taken over and given a new dataset", (t) => {
    const api = fake(t);
    const first = testCase(t);
    first.create();
    const id = first.state.id;
    first.delete();
    // The test case is left, its dataset is gone.
    expect(cases(api.state)).toHaveLength(1);
    expect(datasets(api.state)).toHaveLength(0);
    // Running the same instance again (the example, say) works: the test
    // case carries its marker.
    const again = first;
    again.create();
    expect(again.output.join("\n")).toContain("taken over and given a new dataset");
    expect(again.state.id).toBe(id);
    expect(again.state.existing ?? undefined).toBe(undefined);
    expect(datasets(api.state)).toHaveLength(1);
    expect(cases(api.state)[0].dataset_uuid).toBe(datasets(api.state)[0].dataset_uuid);
    again.waitReady();
    again.update();
    expect(datasets(api.state)).toHaveLength(1);
    again.delete();
    expect(datasets(api.state)).toHaveLength(0);
});

test("a test case an earlier delete left in another workspace is not taken over", (t) => {
    const api = fake(t);
    const c = testCase(t);
    c.create();
    c.delete();
    c.redefine({ ...c.definition, workspace_uuid: "ws-2" });
    expect(() => c.create()).toThrow(/is in workspace ws-1, and a test case's workspace can't change/);
    expect(cases(api.state)[0].workspace_uuid).toBe("ws-1");
}, { explore: false }); // checks an error message, which faults change

test("someone else's test case without a dataset is refused and not changed", (t) => {
    const api = fake(t);
    const theirs = addCase(api.state, "qa-basics", "ws-1", false);
    expect(() => testCase(t).create()).toThrow(/adopt: true/);
    expect(theirs.dataset_uuid).toBe("ds-theirs");
    expect(theirs.version).toBe(1);
}, { explore: false }); // checks an error message, which faults change

test("a lost dataset create for rows that changed since is deleted, not left behind", (t) => {
    const api = fake(t);
    // The dataset is made, but its answer and every look for it are lost:
    // the create stays pending.
    api.fault("POST /gen-ai/evaluation_datasets", "lost", { times: 1 });
    api.fault("GET /gen-ai/evaluation_datasets", 500, { times: 18 }); // every look create makes
    const c = testCase(t);
    c.create();
    expect(c.state.dataset_create_sent).toBeDefined();
    expect(datasets(api.state)).toHaveLength(1);
    const lost = datasets(api.state)[0].dataset_uuid;
    // New rows: the dataset made for the old ones is found by its own name and deleted.
    c.redefine({ ...c.definition, rows: [...ROWS, { query: "What is the capital of France?", expected_response: "Paris" }] });
    c.update();
    expect(api.state.datasets.has(lost)).toBe(false);
    expect(datasets(api.state)).toHaveLength(1);
    expect(datasets(api.state)[0].row_count).toBe(3);
    expect(c.state.dataset_uuid).toBe(datasets(api.state)[0].dataset_uuid);
    expect(cases(api.state)).toHaveLength(1);
    c.delete();
    expect(datasets(api.state)).toHaveLength(0);
}, { explore: false }); // the test makes its own faults

test("a runs list DigitalOcean answers 404 for a while is asked again", (t) => {
    const api = fake(t);
    const c = testCase(t);
    c.create();
    c.waitReady();
    c.do("run", { agent_uuids: "agent-0001" });
    const run = /Started evaluation run (\S+)/.exec(c.output.join("\n"))![1];
    // Seen live right after a run finished: the list answered 404 for a test case that exists.
    api.fault("GET /gen-ai/evaluation_test_cases/:id/evaluation_runs", 404, {
        times: 2,
        body: { id: "not_found", message: "failed to find evaluation test case by uuid" },
    });
    c.do("runs");
    expect(c.output.join("\n")).toContain(run);
}, { explore: false }); // the lifecycle test explores runs

