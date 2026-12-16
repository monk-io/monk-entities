// Recorded tests for digitalocean-container-registry, run by
// `monk entity test src/digitalocean-container-registry`.
//
// Recordings of live runs against an account that already has a registry
// (DO_TEST_EXISTING_REGISTRY) under a tier:
// - "an account's registry is adopted, read, and left in place on
//   DigitalOcean" adopts that registry (adopt: true), reads it, gets read-only Docker
//   credentials that expire in a minute, and leaves it, sending nothing
//   that changes it;
// - "a registry past the account's tier fails clearly on DigitalOcean"
//   asks for a second registry on a tier that allows one (starter).
// Making and deleting a registry is covered by registry.test.ts on the fake
// API: an account whose tier has room for one more is needed to record it.
// To record them again:
//
//   DIGITALOCEAN_TOKEN=... DO_TEST_EXISTING_REGISTRY=<the account's registry> \
//   DO_TEST_NAME=monk-qa-<something> \
//     monk entity test --record --run 'on DigitalOcean' src/digitalocean-container-registry
//
// The token is never written to the recordings; the Docker credentials' auth,
// which the recorder keeps, is replaced in it by hand.
import { test, expect, Test } from "monk/test";
import { Registry } from "../registry.ts";

const API = "https://api.digitalocean.com/v2";
const ADOPTED = "an account's registry is adopted, read, and left in place on DigitalOcean";
const FULL = "a registry past the account's tier fails clearly on DigitalOcean";

/** Points t at DigitalOcean, or at the recording of from. */
function digitalocean(t: Test, from?: string) {
    t.recorded(API, from ? { from } : undefined);
    t.provider("digitalocean", { token: t.env("DIGITALOCEAN_TOKEN", "test-token", { secret: true }) });
}

/** The requests that change something on DigitalOcean. */
function changes(t: Test): string[] {
    return t.http.requests().filter((x) => /^(POST|PUT|PATCH|DELETE) /.test(x));
}

test(ADOPTED, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_EXISTING_REGISTRY", "monk");
    const r = t.entity(Registry, { name, region: "nyc3", adopt: true, "permitted-secrets": { "monk-qa-docker-config": true } } as any);
    r.create();
    expect(r.state.existing).toBe(true);
    r.waitReady();
    r.update();
    r.do("get-registry");
    r.do("list-repositories");
    r.do("get-storage-usage");
    // Read-only Docker credentials that expire in a minute: they change nothing.
    r.do("docker-credentials", { secret: "monk-qa-docker-config", expiry_seconds: "60" });
    expect(r.output.join("\n")).toContain("written to secret monk-qa-docker-config");
    r.waitDeleted();
    expect(r.state.existing ?? undefined).toBe(undefined);
    expect(changes(t)).toEqual([]);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in registry.test.ts

test(FULL, (t) => {
    digitalocean(t);
    const name = t.env("DO_TEST_NAME", "monk-qa-registry");
    const r = t.entity(Registry, { name, region: "fra1" });
    expect(() => r.create()).toThrow(/tier \(starter\) allows no more registries/);
    expect(r.state.name ?? undefined).toBe(undefined);
}, { explore: false }); // a replay answers every look the way it was recorded, so it can't show what a lost request did; faults are explored on the fake API in registry.test.ts
