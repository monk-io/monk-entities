// Functions whose code comes from a blob, as a stack ships it, run by
// `monk entity test src/aws-lambda` against the fake Lambda API.
import { test, expect, Test, json } from "monk/test";
import { LambdaFunction } from "../function.ts";
import { lambda, LAMBDA } from "./fake-lambda.ts";

const FN = {
    region: "us-east-1",
    function_name: "from-blob",
    blob_name: "from-blob-code",
    runtime: "nodejs20.x",
    role: "arn:aws:iam::123456789012:role/lambda",
    handler: "index.handler",
    timeout: 10,
    memory_size: 128,
};

const V1 = { "index.js": "exports.handler = async () => ({ version: 1 });\n", "package.json": "{\"name\":\"from-blob\"}\n" };
const V2 = { "index.js": "exports.handler = async () => ({ version: 2 });\n", "package.json": "{\"name\":\"from-blob\"}\n" };

function aws(t: Test) {
    t.provider("aws", { Access: "AKIAEXAMPLE", Secret: "secret" });
}

/** The file names in a base64 ZIP, from its central directory. */
function zipNames(b64: string): string[] {
    const bin = atob(b64);
    const names: string[] = [];
    for (let i = bin.indexOf("PK\x01\x02"); i >= 0; i = bin.indexOf("PK\x01\x02", i + 4)) {
        const len = bin.charCodeAt(i + 28) | (bin.charCodeAt(i + 29) << 8);
        names.push(bin.slice(i + 46, i + 46 + len));
    }
    return names.sort();
}

test("a function is created from a blob, and its code is updated when the blob changes", (t) => {
    aws(t);
    const api = t.use(lambda);
    t.blob("from-blob-code", V1);
    const f = t.entity(LambdaFunction, FN);
    f.create();
    f.waitReady();
    expect(f.state.existing).toBe(false);
    expect(api.state.uploads.length).toBe(1);
    expect(zipNames(api.state.uploads[0].zip)).toEqual(["index.js", "package.json"]);
    const first = f.state.code_sha256;
    expect(first).toBe(api.state.configs.get("from-blob").CodeSha256);

    // Nothing changed: the code is not uploaded again.
    f.update();
    if (!t.exploring) expect(api.state.uploads.length).toBe(1);
    expect(f.state.code_sha256).toBe(first);

    // The stack ships new code under the same blob name.
    t.blob("from-blob-code", V2);
    f.update();
    f.waitReady();
    if (!t.exploring) expect(api.state.uploads.length).toBe(2);
    expect(f.state.code_sha256).not.toBe(first);
    expect(f.state.code_sha256).toBe(api.state.configs.get("from-blob").CodeSha256);

    // A configuration change alone leaves the code as it is.
    f.redefine({ ...FN, memory_size: 256 });
    f.update();
    if (!t.exploring) expect(api.state.uploads.length).toBe(2);
    expect(api.state.configs.get("from-blob").MemorySize).toBe(256);

    f.waitDeleted();
    expect(api.state.configs.has("from-blob")).toBe(false);
});

test("update-code uploads the blob again on demand", (t) => {
    aws(t);
    const api = t.use(lambda);
    t.blob("from-blob-code", V1);
    const f = t.entity(LambdaFunction, FN);
    f.create();
    t.blob("from-blob-code", V2);
    f.do("update-code");
    expect(api.state.uploads.length).toBe(2);
    expect(f.state.code_sha256).toBe(api.state.configs.get("from-blob").CodeSha256);
}, { explore: false });

test("a missing blob is reported by name", (t) => {
    aws(t);
    t.use(lambda);
    const f = t.entity(LambdaFunction, { ...FN, blob_name: "no-such-blob" });
    expect(() => f.create()).toThrow(/no-such-blob/);
}, { explore: false });

test("zip_file takes the place of a blob", (t) => {
    aws(t);
    const api = t.use(lambda);
    const zip = "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==";
    const f = t.entity(LambdaFunction, { ...FN, blob_name: undefined, zip_file: zip });
    f.create();
    expect(api.state.uploads[0].zip).toBe(zip);
}, { explore: false });

test("a function waits for a role that Lambda can't assume yet", (t) => {
    aws(t);
    const api = t.use(lambda);
    t.blob("from-blob-code", V1);
    // A role made moments before is refused until IAM has spread it.
    let refusals = 2;
    t.http.use(`POST ${LAMBDA}/2015-03-31/functions`, (_req, next) => {
        if (refusals-- > 0) {
            return json(400, { Type: "User", message: "The role defined for the function cannot be assumed by Lambda." });
        }
        return next();
    });
    const f = t.entity(LambdaFunction, FN);
    f.create();
    expect(refusals).toBe(-1);
    expect(api.state.configs.has("from-blob")).toBe(true);
    expect(f.state.existing).toBe(false);
}, { explore: false });
