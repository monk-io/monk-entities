// The checksum S3 wants on configuration PUTs, computed without btoa, which
// encodes a binary string wrongly on Goja (where catalog packages run).
import { test, expect } from "monk/test";
import { checksumHeader, hexToBase64 } from "../s3-objects.ts";

test("a body's checksum is the base64 of its SHA-256", () => {
    expect(checksumHeader("")["x-amz-checksum-sha256"]).toBe("47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
    expect(checksumHeader("<Tagging/>")["x-amz-checksum-sha256"]).toBe("SjCr612r9hIXLS7oNBYhiRvDYGul3xmLsEXBMOoJrUI=");
    expect(checksumHeader("a")["x-amz-checksum-sha256"]).toBe("ypeBEsobvcr6wjGzmiPcTaeG7/gUfE5yuYB3ha/uSLs=");
});

test("hex of any length becomes padded base64", () => {
    expect(hexToBase64("")).toBe("");
    expect(hexToBase64("ff00")).toBe("/wA=");
    expect(hexToBase64("ffee01dd")).toBe("/+4B3Q==");
});
