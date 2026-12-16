import { action } from "monkec/base";
import { ensureOwned, leaveAdopted, httpFailure } from "monkec-ts/resilience";
import cli from "cli";
import {
  CloudflareEntity,
  errorCodes,
  type CloudflareEntityDefinition,
  type CloudflareEntityState,
  type RequestOptions,
} from "./cloudflare-base.ts";

/** R2's code for a bucket name deleted too recently to be made again. */
const RECREATE_BLOCKED = 10073;

/**
 * How long to wait (ms, at most 75 s) when e is R2 refusing to make a bucket
 * whose name was deleted moments ago; undefined for any other failure.
 */
export function recreateBlockedFor(e: unknown, now = Date.now()): number | undefined {
  const f = httpFailure(e);
  if (f === undefined) return undefined;
  const body = f.body;
  if (f.status !== 409 || !errorCodes(body).includes(RECREATE_BLOCKED)) return undefined;
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  const until = Date.parse(text.match(/blocked until (\S+?Z)/)?.[1] ?? "");
  const ms = Number.isNaN(until) ? 60_000 : until - now + 1_000;
  return Math.min(Math.max(ms, 1_000), 75_000);
}

// ownership: state-only, R2 buckets carry no tags, labels or free-text field to hold a marker

/** A CORS rule, as R2 takes it. */
export interface R2CorsRule {
  /** @description Rule name */
  id?: string;
  /** @description What the rule allows */
  allowed: {
    /** @description Origins allowed, e.g. https://example.com, or * */
    origins: string[];
    /** @description Methods allowed: GET, PUT, POST, DELETE, HEAD */
    methods: string[];
    /** @description Request headers allowed */
    headers?: string[];
  };
  /** @description Response headers browsers may read */
  exposeHeaders?: string[];
  /** @description Seconds a browser may cache the preflight answer */
  maxAgeSeconds?: number;
}

/** A lifecycle rule, as R2 takes it. */
export interface R2LifecycleRule {
  /** @description Rule name, unique in the bucket */
  id: string;
  /** @description Whether the rule applies */
  enabled: boolean;
  /** @description Which objects the rule applies to */
  conditions?: {
    /** @description Key prefix; empty for every object */
    prefix?: string;
  };
  /** @description Delete objects: after maxAge seconds ({type: Age, maxAge}) or on a date ({type: Date, date}) */
  deleteObjectsTransition?: { condition: { type: string; maxAge?: number; date?: string } };
  /** @description Abort unfinished multipart uploads after maxAge seconds ({type: Age, maxAge}) */
  abortMultipartUploadsTransition?: { condition: { type: string; maxAge?: number } };
  /** @description Move objects to another storage class, e.g. [{condition: {type: Age, maxAge}, storageClass: InfrequentAccess}] */
  storageClassTransitions?: Array<{ condition: { type: string; maxAge?: number; date?: string }; storageClass: string }>;
}

/**
 * Cloudflare R2 bucket
 * @see https://developers.cloudflare.com/api/resources/r2/subresources/buckets/
 */
export interface CloudflareR2BucketDefinition extends CloudflareEntityDefinition {
  /** @description Bucket name (3-63 characters: lowercase letters, digits and hyphens) */
  name: string;
  /** @description Where the bucket's data is kept (asked for at creation only) */
  location_hint?: "wnam" | "enam" | "weur" | "eeur" | "apac" | "oc";
  /** @description Storage class new objects get (default Standard) */
  storage_class?: "Standard" | "InfrequentAccess";
  /**
   * @description Data-residency jurisdiction, fixed when the bucket is created. Bucket
   * names are scoped per jurisdiction, so this must be the one the bucket lives in, or
   * the entity won't see it.
   * @default "default"
   */
  jurisdiction?: "default" | "eu" | "fedramp";
  /** @description CORS rules, replacing the bucket's; left out, the bucket's are kept (to remove them all, use clear_cors_rules) */
  cors_rules?: R2CorsRule[];
  /**
   * @description Remove every CORS rule from the bucket, and keep it without any. Monk passes an
   * empty cors_rules list on as no list at all, which keeps the bucket's rules, so removing them
   * needs this. Can't be set together with cors_rules
   */
  clear_cors_rules?: boolean;
  /** @description Lifecycle rules (replacing the bucket's, including the default multipart-abort rule); left out the bucket's are kept (to remove them all, use clear_lifecycle_rules) */
  lifecycle_rules?: R2LifecycleRule[];
  /**
   * @description Remove every lifecycle rule from the bucket, the default multipart-abort rule
   * included, and keep it without any. Needed because an empty lifecycle_rules list reaches the
   * entity as no list. Can't be set together with lifecycle_rules
   */
  clear_lifecycle_rules?: boolean;
  /** @description Serve the bucket publicly at its r2.dev URL; left out it is kept as it is */
  r2_dev_access?: boolean;
  /**
   * @description Delete the bucket when the entity is deleted; false makes delete fail until it is set
   * @default true
   */
  allow_destructive_delete?: boolean;
}

export interface CloudflareR2BucketState extends CloudflareEntityState {
  /** @description Bucket name */
  id?: string;
  /** @description S3-compatible endpoint */
  endpoint?: string;
  /** @description When the bucket was created */
  created_on?: string;
  /** @description Where the bucket's data is kept */
  location?: string;
  /** @description Storage class new objects get */
  storage_class?: string;
  /** @description Jurisdiction the bucket lives in */
  jurisdiction?: string;
  /** @description The bucket's public r2.dev domain, while r2.dev access is on */
  r2_dev_domain?: string;
}

interface Bucket {
  name: string;
  creation_date?: string;
  location?: string;
  storage_class?: string;
  jurisdiction?: string;
}

// Cloudflare R2 pricing, https://developers.cloudflare.com/r2/pricing/ (December 2026).
// Operations are per million; storage per GB-month. Each account gets 10 GB-month
// of Standard storage, 1 million Class A and 10 million Class B operations a month
// free, shared by all its buckets and not subtracted here. Egress is free.
const RATES = {
  Standard: { storage: 0.015, classA: 4.5, classB: 0.36 },
  InfrequentAccess: { storage: 0.01, classA: 9.0, classB: 0.9, retrievalPerGB: 0.01 },
};
const GB = 1024 * 1024 * 1024;
// https://developers.cloudflare.com/r2/pricing/#class-a-operations (and class B, free)
const CLASS_A = new Set([
  "ListBuckets", "PutBucket", "ListObjects", "PutObject", "CopyObject", "CompleteMultipartUpload",
  "CreateMultipartUpload", "LifecycleStorageTierTransition", "ListMultipartUploads", "UploadPart",
  "UploadPartCopy", "ListParts", "PutBucketEncryption", "PutBucketCors", "PutBucketLifecycleConfiguration",
]);
const FREE_OPS = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);

/** Cloudflare's code for a bucket that still holds objects. */
const BUCKET_NOT_EMPTY = 10008;

/**
 * @description Cloudflare R2 Bucket entity.
 * Creates and manages an R2 bucket, its CORS and lifecycle rules and its
 * public r2.dev access. A bucket with the definition's name that this entity
 * didn't create is refused unless `adopt: true`; an adopted bucket is never
 * changed or deleted.
 *
 * `cors_rules` and `lifecycle_rules` replace the bucket's rules; left out,
 * the bucket's own are kept. Monk passes an empty list on as no list, so
 * `clear_cors_rules: true` / `clear_lifecycle_rules: true` say "no rules":
 * the entity removes them all and keeps them removed. Setting a list and its
 * clear flag together is an error.
 *
 * Cloudflare deletes only empty buckets: deleting the entity fails, saying
 * so, while the bucket holds objects. `allow_destructive_delete: false`
 * makes delete fail on purpose; the `force-delete` action deletes anyway.
 *
 * ## Secrets
 * - Reads: `secret_ref` (default `cloudflare-api-token`) — needs Workers R2 Storage:Edit on the account
 * - Reads: `cloudflare-account-id` when `account_id` is left out (optional)
 *
 * ## State Fields for Composition
 * - `state.id` - Bucket name
 * - `state.endpoint` - S3-compatible endpoint (jurisdiction-specific for eu and fedramp)
 * - `state.r2_dev_domain` - Public r2.dev domain, when `r2_dev_access` is on
 *
 * ## Composing with Other Entities
 * Works with:
 * - `cloudflare/cloudflare-r2-custom-domain` - Serves the bucket on a hostname of a zone
 *
 * ## Actions
 * - `get-info` - The bucket and its settings as Cloudflare has them
 * - `force-delete` - Delete the bucket (not an adopted one) even with allow_destructive_delete: false
 * - `get-cost-estimate` / `costs` - Monthly cost from stored data and the last 30 days' operations
 */
export class CloudflareR2Bucket extends CloudflareEntity<CloudflareR2BucketDefinition, CloudflareR2BucketState> {
  static readonly readiness = { period: 5, initialDelay: 1, attempts: 12 };

  override create(): void {
    this.checkDefinition();
    const accountId = this.accountId();
    const name = this.definition.name;
    const { resource, existing } = ensureOwned<Bucket>({
      find: () => this.getBucket(accountId, name),
      create: () => {
        const body: Record<string, unknown> = { name };
        if (this.definition.location_hint) body.locationHint = this.definition.location_hint;
        if (this.definition.storage_class) body.storageClass = this.definition.storage_class;
        const post = () => this.call<Bucket>("POST", `/accounts/${accountId}/r2/buckets`, body, { ...this.scoped(), once: true });
        try {
          return post();
        } catch (e) {
          // A name deleted in the last minute can't be made again until a
          // time the answer gives: wait for it once (nothing was created).
          const wait = recreateBlockedFor(e);
          if (wait === undefined) throw e;
          cli.output(`R2 bucket ${name} was deleted moments ago; waiting ${Math.ceil(wait / 1000)} s to make it again`);
          sleep(wait);
          return post();
        }
      },
      owner: this.path,
      adopt: this.definition.adopt,
      ownedBefore: !!this.state.id && !this.state.existing,
      what: `R2 bucket ${name}`,
    });
    this.state.existing = existing;
    this.record(accountId, resource);
    if (!existing) this.converge(accountId, resource);
  }

  override update(): void {
    this.checkDefinition();
    if (leaveAdopted(this.state.existing, `R2 bucket ${this.definition.name}`, "update")) return;
    const accountId = this.accountId();
    if (this.state.id && this.state.id !== this.definition.name) {
      throw new Error(`R2 bucket ${this.state.id} can't be renamed to ${this.definition.name}; delete the entity and create it again`);
    }
    const current = this.state.id ? this.getBucket(accountId, this.state.id) : undefined;
    if (!current) {
      // Gone (deleted outside Monk): make it again.
      this.state.id = undefined;
      this.create();
      return;
    }
    this.record(accountId, current);
    this.converge(accountId, current);
  }

  override delete(): void {
    const name = this.state.id ?? this.definition.name;
    if (leaveAdopted(this.state.existing, `R2 bucket ${name}`, "delete")) return;
    if (!this.state.id) {
      cli.output("R2 bucket was never created; nothing to delete");
      return;
    }
    if (this.definition.allow_destructive_delete === false) {
      throw new Error(
        `R2 bucket ${name} is kept: allow_destructive_delete is false. Remove it, or run the force-delete action, to delete the bucket`
      );
    }
    this.destroy();
  }

  override checkReadiness(): boolean {
    if (!this.state.id) return false;
    return !!this.getBucket(this.accountId(), this.state.id);
  }

  @action("get-info")
  getInfo(): void {
    if (!this.state.id) {
      cli.output("No bucket yet");
      return;
    }
    const accountId = this.accountId();
    const base = this.bucketPath(accountId, this.state.id);
    const bucket = this.getBucket(accountId, this.state.id);
    if (!bucket) {
      cli.output(JSON.stringify({ missing: true }, null, 2));
      return;
    }
    const info = {
      ...bucket,
      cors_rules: this.getOrUndefined<any>(`${base}/cors`, this.scoped())?.rules ?? [],
      lifecycle_rules: this.call<any>("GET", `${base}/lifecycle`, undefined, this.scoped())?.rules ?? [],
      r2_dev: this.call<any>("GET", `${base}/domains/managed`, undefined, this.scoped()),
      endpoint: this.state.endpoint,
    };
    cli.output(JSON.stringify(info, null, 2));
  }

  @action("force-delete")
  forceDelete(): void {
    const name = this.state.id ?? this.definition.name;
    if (this.state.existing) {
      cli.output(`Refused: R2 bucket ${name} was adopted, not made by this entity; Monk never deletes it`);
      return;
    }
    if (!this.state.id) {
      cli.output("No bucket to delete");
      return;
    }
    this.destroy();
  }

  @action("get-cost-estimate")
  getCostEstimate(): void {
    const name = this.state.id ?? this.definition.name;
    cli.output("Cloudflare R2 bucket cost estimate");
    cli.output(`  Bucket:     ${name}${this.state.existing ? " - adopted, not made by this entity (counted as 0)" : ""}`);
    if (!this.state.id) {
      cli.output("  No bucket yet: $0.00 per month");
      return;
    }
    let u: ReturnType<CloudflareR2Bucket["usage"]>;
    try {
      u = this.usage();
    } catch (err) {
      // Reported, not thrown: running the action again would only send the analytics query again.
      cli.output(`  Usage:      unavailable (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    cli.output(`  Standard:  ${u.standardGB.toFixed(3)} GB at $${RATES.Standard.storage} per GB-month = $${u.standardStorage.toFixed(2)}`);
    cli.output(`  Infrequent: ${u.iaGB.toFixed(3)} GB at $${RATES.InfrequentAccess.storage} per GB-month = $${u.iaStorage.toFixed(2)}`);
    cli.output(`  Objects:    ${u.objects}`);
    cli.output(
      `  Last 30 days: ${u.classA} Class A operations ($${RATES.Standard.classA}/million), ${u.classB} Class B ($${RATES.Standard.classB}/million), ${u.free} free = $${u.operations.toFixed(2)}`
    );
    cli.output(`  Total:      $${(this.state.existing ? 0 : u.total).toFixed(2)} per month`);
    cli.output(
      "Notes: storage is what the bucket holds now; operations assume the next month is like the last 30 days, all billed at the bucket's default " +
        "storage class rates. The account's free allowance (10 GB-month, 1 million Class A and 10 million Class B operations a month) is shared by all " +
        "buckets and not subtracted. Infrequent Access retrieval ($0.01 per GB) is not included. Egress is free."
    );
  }

  @action("costs")
  costs(): void {
    let amount = 0;
    let error: string | undefined;
    if (this.state.id && !this.state.existing) {
      try {
        amount = this.usage().total;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const month: Record<string, string> = { amount: amount.toFixed(2), currency: "USD" };
    if (error) month.error = error;
    cli.output(JSON.stringify({ type: "cloudflare-r2-bucket", costs: { month } }));
  }

  /** Stored data (R2's usage summary) and the last 30 days' operations (GraphQL analytics), priced. */
  private usage() {
    const accountId = this.accountId();
    const name = this.state.id as string;
    const u = this.call<any>("GET", `${this.bucketPath(accountId, name)}/usage`, undefined, this.scoped()) ?? {};
    const standardGB = (Number(u.payloadSize ?? 0) + Number(u.metadataSize ?? 0)) / GB;
    const iaGB = (Number(u.infrequentAccessPayloadSize ?? 0) + Number(u.infrequentAccessMetadataSize ?? 0)) / GB;
    const objects = Number(u.objectCount ?? 0) + Number(u.infrequentAccessObjectCount ?? 0);

    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    const res = this.envelope<any>("POST", "/graphql", {
      query:
        "query($a:String!,$b:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){" +
        "r2OperationsAdaptiveGroups(limit:1000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e})" +
        "{sum{requests} dimensions{actionType}}}}}",
      variables: { a: accountId, b: name, s: start.toISOString(), e: end.toISOString() },
    }) as any;
    if (Array.isArray(res?.errors) && res.errors.length) {
      throw new Error(`Cloudflare analytics: ${res.errors.map((e: any) => e?.message).join("; ")}`);
    }
    const groups: any[] = res?.data?.viewer?.accounts?.[0]?.r2OperationsAdaptiveGroups ?? [];
    let classA = 0;
    let classB = 0;
    let free = 0;
    for (const g of groups) {
      const n = Number(g?.sum?.requests ?? 0);
      const op = String(g?.dimensions?.actionType ?? "");
      if (FREE_OPS.has(op)) free += n;
      else if (CLASS_A.has(op)) classA += n;
      else classB += n;
    }
    const rates = this.state.storage_class === "InfrequentAccess" ? RATES.InfrequentAccess : RATES.Standard;
    const standardStorage = standardGB * RATES.Standard.storage;
    const iaStorage = iaGB * RATES.InfrequentAccess.storage;
    const operations = (classA / 1e6) * rates.classA + (classB / 1e6) * rates.classB;
    return { standardGB, iaGB, objects, classA, classB, free, standardStorage, iaStorage, operations, total: standardStorage + iaStorage + operations };
  }

  /** A list of rules and the flag that clears them contradict each other. */
  private checkDefinition(): void {
    const d = this.definition;
    if (d.clear_cors_rules && d.cors_rules?.length) {
      throw new Error("Set either cors_rules or clear_cors_rules: true, not both");
    }
    if (d.clear_lifecycle_rules && d.lifecycle_rules?.length) {
      throw new Error("Set either lifecycle_rules or clear_lifecycle_rules: true, not both");
    }
  }

  /** Requests to a bucket outside the default jurisdiction carry its jurisdiction. */
  private scoped(): RequestOptions {
    const j = this.definition.jurisdiction;
    return j && j !== "default" ? { headers: { "cf-r2-jurisdiction": j } } : {};
  }

  private bucketPath(accountId: string, name: string): string {
    return `/accounts/${accountId}/r2/buckets/${name}`;
  }

  private getBucket(accountId: string, name: string): Bucket | undefined {
    return this.getOrUndefined<Bucket>(this.bucketPath(accountId, name), this.scoped());
  }

  /** Puts the definition's storage class, CORS and lifecycle rules and r2.dev access on one of our buckets. */
  private converge(accountId: string, current: Bucket): void {
    const d = this.definition;
    const base = this.bucketPath(accountId, current.name);
    if (d.storage_class && current.storage_class && current.storage_class !== d.storage_class) {
      this.call("PATCH", base, undefined, {
        headers: { ...(this.scoped().headers ?? {}), "cf-r2-storage-class": d.storage_class },
      });
      this.state.storage_class = d.storage_class;
      cli.output(`Set the default storage class of R2 bucket ${current.name} to ${d.storage_class}`);
    }
    const cors = d.clear_cors_rules ? [] : d.cors_rules;
    if (cors !== undefined) {
      const have = this.getOrUndefined<any>(`${base}/cors`, this.scoped())?.rules ?? [];
      const want = cors.map(corsRule);
      if (canonical(have.map(corsRule)) !== canonical(want)) {
        // R2 refuses an empty CORS list: no rules is no CORS configuration.
        if (want.length) {
          this.call("PUT", `${base}/cors`, { rules: want }, this.scoped());
          cli.output(`Set the CORS rules of R2 bucket ${current.name}`);
        } else {
          this.remove(`${base}/cors`, this.scoped());
          cli.output(`Removed the CORS rules of R2 bucket ${current.name}`);
        }
      }
    }
    const lifecycle = d.clear_lifecycle_rules ? [] : d.lifecycle_rules;
    if (lifecycle !== undefined) {
      const have = this.call<any>("GET", `${base}/lifecycle`, undefined, this.scoped())?.rules ?? [];
      const want = lifecycle.map(lifecycleRule);
      if (canonical(have.map(lifecycleRule)) !== canonical(want)) {
        this.call("PUT", `${base}/lifecycle`, { rules: want }, this.scoped());
        cli.output(want.length ? `Set the lifecycle rules of R2 bucket ${current.name}` : `Removed the lifecycle rules of R2 bucket ${current.name}`);
      }
    }
    if (d.r2_dev_access !== undefined) {
      let managed = this.call<any>("GET", `${base}/domains/managed`, undefined, this.scoped());
      if (!!managed?.enabled !== d.r2_dev_access) {
        managed = this.call<any>("PUT", `${base}/domains/managed`, { enabled: d.r2_dev_access }, this.scoped());
        cli.output(`Turned r2.dev access ${d.r2_dev_access ? "on" : "off"} for R2 bucket ${current.name}`);
      }
      this.state.r2_dev_domain = managed?.enabled ? managed.domain : undefined;
    }
  }

  private destroy(): void {
    const name = this.state.id as string;
    let removed: boolean;
    try {
      removed = this.remove(this.bucketPath(this.accountId(), name), this.scoped());
    } catch (e) {
      const f = httpFailure(e);
      if (f && errorCodes(f.body).includes(BUCKET_NOT_EMPTY)) {
        throw new Error(
          `R2 bucket ${name} still holds objects, and Cloudflare deletes only empty buckets. ` +
            "Delete its objects (e.g. with a lifecycle rule that deletes them, or an S3 client), then delete again"
        );
      }
      throw e;
    }
    cli.output(removed ? `Deleted R2 bucket ${name}` : `R2 bucket ${name} was already gone`);
    this.state.id = undefined;
    this.state.r2_dev_domain = undefined;
  }

  private record(accountId: string, b: Bucket): void {
    this.state.id = b.name;
    this.state.created_on = b.creation_date ?? this.state.created_on;
    this.state.location = b.location ?? this.state.location;
    this.state.storage_class = b.storage_class ?? this.state.storage_class ?? this.definition.storage_class ?? "Standard";
    this.state.jurisdiction = b.jurisdiction ?? this.definition.jurisdiction ?? "default";
    this.state.endpoint = endpointFor(accountId, this.state.jurisdiction);
  }
}

/** Jurisdiction-restricted buckets have their own hostname: https://developers.cloudflare.com/r2/reference/data-location/ */
function endpointFor(accountId: string, jurisdiction?: string): string {
  if (jurisdiction && jurisdiction !== "default") return `https://${accountId}.${jurisdiction}.r2.cloudflarestorage.com`;
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/** A CORS rule with only the fields R2 keeps, so rules compare equal however they were written. */
function corsRule(r: any): any {
  const out: any = { allowed: { origins: [...(r?.allowed?.origins ?? [])], methods: [...(r?.allowed?.methods ?? [])] } };
  if (r?.allowed?.headers?.length) out.allowed.headers = [...r.allowed.headers];
  if (r?.id) out.id = r.id;
  if (r?.exposeHeaders?.length) out.exposeHeaders = [...r.exposeHeaders];
  if (typeof r?.maxAgeSeconds === "number") out.maxAgeSeconds = r.maxAgeSeconds;
  return out;
}

/** A lifecycle rule with only the fields R2 keeps. */
function lifecycleRule(r: any): any {
  const out: any = { id: r?.id, enabled: r?.enabled !== false, conditions: { prefix: r?.conditions?.prefix ?? "" } };
  if (r?.deleteObjectsTransition) out.deleteObjectsTransition = r.deleteObjectsTransition;
  if (r?.abortMultipartUploadsTransition) out.abortMultipartUploadsTransition = r.abortMultipartUploadsTransition;
  if (r?.storageClassTransitions?.length) out.storageClassTransitions = r.storageClassTransitions;
  return out;
}

/** JSON with object keys sorted, for comparing. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
