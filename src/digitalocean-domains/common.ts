import { ensureOwned } from "monkec/resilience";
import { request, field, listAll, createOnce, CreateOnce, Created, FindCreated, PendingCreate } from "monkec/digitalocean";

/** What createOwned found or made. */
export interface OwnedCreate<T> {
    made: Created<T>;
    /** Someone else's, adopted (adopt: true): never changed or deleted. */
    existing: boolean;
}

/**
 * createOnce under the adoption rule (ensureOwned): a resource found before
 * any create is sent is someone else's, refused unless rule.adopt (or
 * rule.ownedBefore); a create whose answer was lost is the entity's own,
 * found by createOnce (also across steps, while state.create_sent is set).
 */
export function createOwned<T>(
    state: PendingCreate,
    spec: CreateOnce<T>,
    rule: { owner: string; adopt?: boolean; ownedBefore?: boolean },
): OwnedCreate<T> {
    const create = () => createOnce(state, { ...spec, adopt: false });
    if (state.create_sent != null) return { made: create(), existing: false };
    const { resource, existing } = ensureOwned<Created<T>>({
        find: (): Created<T> | undefined => {
            const r = spec.find();
            const first: T | undefined | null = Array.isArray(r) ? r[0] : r;
            return first === undefined || first === null ? undefined : { resource: first as T, adopted: false, pending: false };
        },
        create,
        owner: rule.owner,
        adopt: rule.adopt,
        ownedBefore: rule.ownedBefore,
        what: spec.what,
    });
    return { made: resource, existing };
}

/** A DNS record as the DigitalOcean API holds it. */
export interface DomainRecord {
    id: number;
    type: string;
    name: string;
    data: string;
    ttl?: number;
    priority?: number | null;
    port?: number | null;
    weight?: number | null;
    flags?: number | null;
    tag?: string | null;
}

/** What a DNS record is made of, as a create sends it. */
export interface RecordSpec {
    type: string;
    /** The record's name within the domain; "@" for the domain itself. */
    name: string;
    data: string;
    ttl?: number;
    priority?: number;
    port?: number;
    weight?: number;
    flags?: number;
    tag?: string;
}

/** Record types whose data is a host name. */
const HOST_DATA = ["CNAME", "MX", "NS", "SRV", "CAA"];

/** Record types of which a name can have only one. */
const ONE_PER_NAME = ["CNAME"];

/** The fully qualified name of record name in domain. */
export function fqdn(domain: string, name: string): string {
    return name === "@" || name === "" ? domain : `${name}.${domain}`;
}

/** Whether two values of a record's data are the same to DNS. */
function sameData(type: string, a: string, b: string): boolean {
    if (HOST_DATA.indexOf(type) >= 0) {
        const norm = (s: string) => (s || "").toLowerCase().replace(/\.$/, "");
        return norm(a) === norm(b);
    }
    // DigitalOcean answers an AAAA record's address in lower case.
    if (type === "AAAA") return (a || "").toLowerCase() === (b || "").toLowerCase();
    return a === b;
}

/** The fields besides data that tell records of a type and name apart. */
type ExtraField = "priority" | "port" | "weight" | "flags" | "tag";
const EXTRA_FIELDS: Record<string, ExtraField[]> = {
    MX: ["priority"] as ExtraField[],
    SRV: ["priority", "port", "weight"] as ExtraField[],
    CAA: ["flags", "tag"] as ExtraField[],
};

/**
 * Whether record r has the fields besides data that spec sets, for the
 * types that have them (MX priority; SRV priority, port and weight; CAA
 * flags and tag). A field spec leaves out matches any value.
 */
function sameExtras(type: string, r: DomainRecord, spec: RecordSpec): boolean {
    for (const f of EXTRA_FIELDS[type] || []) {
        if (spec[f] !== undefined && r[f] !== spec[f]) return false;
    }
    return true;
}

/** The records of domain with type and name, all pages of them. */
export function listRecords(domain: string, type: string, name: string): DomainRecord[] {
    const q = `type=${encodeURIComponent(type)}&name=${encodeURIComponent(fqdn(domain, name))}`;
    return listAll(`/v2/domains/${domain}/records?${q}`, "domain_records");
}

/** The record of domain that spec describes, if there is one. */
export function findRecord(domain: string, spec: RecordSpec): DomainRecord | undefined {
    const type = spec.type.toUpperCase();
    return listRecords(domain, type, spec.name).find((r) =>
        r.type === type && (ONE_PER_NAME.indexOf(type) >= 0 || (sameData(type, r.data, spec.data) && sameExtras(type, r, spec))));
}

/** The body a create of the record spec describes sends. */
export function recordBody(spec: RecordSpec): any {
    return { ...spec, type: spec.type.toUpperCase() };
}

/** Sends the create of the record spec describes in domain (once: its failures throw). */
export function postRecord(domain: string, spec: RecordSpec): DomainRecord {
    const path = `/v2/domains/${domain}/records`;
    return field(request("POST", path, recordBody(spec)), "domain_record", "POST", path);
}

/**
 * How createOnce and findPending find the record spec describes. A record
 * has no creation time, so one with the record's type, name and data (and
 * the priority, port, weight, flags and tag spec sets) found
 * while a create of it is pending is taken to be what that create made: the
 * look before any create found none (or it was adopted), so another one
 * would have to be added outside Monk in between.
 */
export function recordLookup(domain: string, spec: RecordSpec): FindCreated<DomainRecord> {
    const type = spec.type.toUpperCase();
    return {
        find: () => findRecord(domain, spec),
        owned: (r) => sameData(type, r.data, spec.data) && sameExtras(type, r, spec),
    };
}

/**
 * Fails when an adopted record (one that was there before) isn't what spec
 * asks for: there can be one CNAME per name (ONE_PER_NAME), so one with
 * other data is found too; it is someone else's.
 */
export function refuseOtherData(domain: string, spec: RecordSpec, r: DomainRecord): void {
    const type = spec.type.toUpperCase();
    if (!sameData(type, r.data, spec.data)) {
        throw new Error(`A ${type} record ${fqdn(domain, spec.name)} already exists and points at ` +
            `${r.data}, not ${spec.data}; delete it, or change this record's data`);
    }
}

/**
 * Adds the record spec describes in domain, unless it is there already
 * (then it is used as it is: the action neither changes nor deletes it),
 * for the domain entity's add-*-record actions: an action keeps no state,
 * so a create whose response is lost and isn't found fails, and running the
 * action again finds what it made.
 */
export function ensureRecord(domain: string, spec: RecordSpec, owner: string): { record: DomainRecord; adopted: boolean } {
    const { resource, existing } = ensureOwned<DomainRecord>({
        find: () => findRecord(domain, spec),
        create: () => postRecord(domain, spec),
        owner,
        adopt: true,
        what: `${spec.type.toUpperCase()} record ${fqdn(domain, spec.name)}`,
    });
    if (existing) refuseOtherData(domain, spec, resource);
    return { record: resource, adopted: existing };
}
