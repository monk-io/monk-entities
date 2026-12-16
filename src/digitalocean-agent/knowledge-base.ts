import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, ensureOwned, leaveAdopted, httpFailure } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, FindCreated, PendingCreate } from "monkec/digitalocean";
import { byMarker, defaultProject, markerTag, resolveModel, short } from "./gen-ai.ts";

/** Where a knowledge base takes its documents from: a Spaces bucket or a website. */
export interface DataSource {
    /** @description Spaces bucket to index (or give web_url) */
    spaces_bucket?: string;
    /** @description Region of the Spaces bucket, e.g. nyc3 */
    spaces_region?: string;
    /** @description Folder or object in the bucket (default: all of it) */
    item_path?: string;
    /** @description Website to crawl (or give spaces_bucket) */
    web_url?: string;
    /** @description How far to crawl: scoped, path, domain, subdomains or sitemap (default scoped) */
    crawling_option?: string;
    /** @description Whether to index images and other media on the pages */
    embed_media?: boolean;
    /** @description Chunking: section_based, hierarchical, semantic or fixed_length (default: DigitalOcean's) */
    chunking_algorithm?: string;
}

export interface KnowledgeBaseDefinition {
    /** @description Knowledge base name */
    name: string;
    /** @description Region, e.g. tor1 */
    region: string;
    /** @description Embedding model: name, inference name or UUID; `monk do <instance>/models` lists them */
    embedding_model: string;
    /** @description The documents to index; the knowledge base is kept to exactly these */
    data_sources?: DataSource[];
    /** @description DigitalOcean project ID (default: the account's default project) */
    project_id?: string;
    /** @description OpenSearch database to use (default: DigitalOcean makes one) */
    database_id?: string;
    /** @description Size of the database DigitalOcean makes: small, medium, large or extra_large */
    size?: string;
    /** @description VPC for the database */
    vpc_uuid?: string;
    /** @description Tags */
    tags?: string[];
    /** @description Keep the OpenSearch database DigitalOcean made for it when the knowledge base is deleted (default false) */
    keep_database?: boolean;
    /**
     * @description Use a knowledge base someone else made, as it is: the one
     * with this name, never changed or deleted (nor its database)
     */
    adopt?: boolean;
}

export interface KnowledgeBaseState extends PendingCreate {
    /** @description Knowledge base UUID */
    id?: string;
    /** @description Name */
    name?: string;
    /** @description OpenSearch database ID */
    database_id?: string;
    /** @description Database status, e.g. creating, online */
    database_status?: string;
    /** @description Status of the last indexing job, e.g. in_progress, completed, failed */
    indexing?: string;
    /** @description Whether DigitalOcean made the database for this knowledge base; then it is deleted with it */
    database_created?: boolean;
    /** @description Whether the knowledge base was adopted (adopt: true): someone else's, never changed or deleted */
    existing?: boolean;
    /** @description Random part of the tag that marks the knowledge base as this instance's */
    marker?: string;
    /** @description When a create whose answer was lost was sent (ms); the readiness check looks for the knowledge base by its tag */
    create_sent?: number;
    /** @description Unused here: a knowledge base is created as defined (part of the shared lost-create state) */
    pending_digest?: string;
}

const KBS = "/v2/gen-ai/knowledge_bases";

// Ownership: the knowledge base's tags carry the marker tag
// monk:<path>:<random> (markerTag in gen-ai.ts), not OWNER_TAG:
// DigitalOcean's tags are plain strings of letters, numbers, colons, dashes
// and underscores. Knowledge base names aren't unique on DigitalOcean, so
// another with the same name is no conflict: without adopt the entity makes
// its own, and finds only those with its marker; with adopt: true it uses
// the one with the name.

/** A data source as the API takes it, from one of the definition's. */
function apiSource(s: DataSource): any {
    const out: any = {};
    if (s.spaces_bucket) {
        if (!s.spaces_region) throw new Error(`data source ${s.spaces_bucket} needs spaces_region`);
        out.spaces_data_source = { bucket_name: s.spaces_bucket, region: s.spaces_region, item_path: s.item_path || "" };
    } else if (s.web_url) {
        out.web_crawler_data_source = {
            base_url: s.web_url,
            crawling_option: (s.crawling_option || "scoped").toUpperCase(),
            embed_media: !!s.embed_media,
        };
    } else {
        throw new Error("each data source needs spaces_bucket or web_url");
    }
    if (s.chunking_algorithm) {
        out.chunking_algorithm = `CHUNKING_ALGORITHM_${s.chunking_algorithm.toUpperCase()}`;
    }
    return out;
}

/** What identifies a data source, from the definition or from DigitalOcean. */
function sourceKey(s: any): string {
    // DigitalOcean moved bucket details into spaces_data_source; older
    // sources may have them only at the top level.
    const sp = s.spaces_data_source ?? (s.bucket_name ? { bucket_name: s.bucket_name, region: s.region, item_path: s.item_path } : undefined);
    if (sp) return `spaces:${sp.region}/${sp.bucket_name}/${sp.item_path || ""}`;
    const web = s.web_crawler_data_source;
    if (web) return `web:${String(web.base_url).replace(/\/+$/, "")}`;
    return `other:${s.uuid}`;
}

/**
 * A knowledge base on DigitalOcean's Agent Platform: documents from Spaces
 * buckets or websites, indexed into an OpenSearch database for agents to
 * retrieve from. Attach it to an agent with the agent's knowledge_base_uuids.
 *
 * The knowledge base is tagged with a tag naming the Monk instance, so a
 * create whose response is lost is found again instead of made twice.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.id` - Knowledge base UUID, for an agent's knowledge_base_uuids
 */
export class KnowledgeBase extends MonkEntity<KnowledgeBaseDefinition, KnowledgeBaseState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    static readonly readiness = { period: 20, initialDelay: 10, attempts: 90 };

    /** The tag that marks the knowledge base as this instance's. */
    private marker(): string {
        return markerTag(this.state, this.path, "knowledge-base");
    }

    private tags(): string[] {
        return [...(this.definition.tags || []).filter((t) => !t.startsWith("monk:")), this.marker()];
    }

    private sources(): any[] {
        return (this.definition.data_sources || []).map(apiSource);
    }

    /** The UUID of the defined embedding model. */
    private model(): string {
        const want = (this.definition.embedding_model || "").trim();
        if (!want) throw new Error("embedding_model must be given");
        return resolveModel(want, "knowledgebase", "embedding model");
    }

    /** How createOnce and findPending find this instance's knowledge bases: by its marker tag. */
    private lookup(): FindCreated<any> {
        return byMarker(KBS, "knowledge_bases", this.marker());
    }

    /** The knowledge base and its database's status; nothing if it is gone. */
    private fetch(): any {
        const path = `${KBS}/${this.state.id}`;
        try {
            const resp = request("GET", path);
            // CREATING is the field's default, which DigitalOcean leaves out
            // of its answer (seen live): no status is a database still being made.
            return { kb: field(resp, "knowledge_base", "GET", path), database_status: resp.database_status || "CREATING" };
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    private remember(kb: any, databaseStatus?: string): void {
        this.state.id = kb.uuid;
        this.state.name = kb.name;
        if (kb.database_id) this.state.database_id = kb.database_id;
        if (databaseStatus) this.state.database_status = databaseStatus.toLowerCase();
        const job = kb.last_indexing_job;
        if (job?.status) this.state.indexing = short(job.status, "INDEX_JOB_STATUS_");
    }

    /** What a create sends. */
    private createBody(): any {
        const d = this.definition;
        const body: any = {
            name: d.name,
            region: d.region,
            embedding_model_uuid: this.model(),
            tags: this.tags(),
            datasources: this.sources(),
        };
        const project = d.project_id || defaultProject();
        if (project) body.project_id = project;
        if (d.database_id) body.database_id = d.database_id;
        if (d.vpc_uuid) body.vpc_uuid = d.vpc_uuid;
        if (d.size) body.size = `OPEN_SEARCH_PLAN_SIZE_${d.size.toUpperCase()}`;
        return body;
    }

    /**
     * The knowledge base adopt: true names: the one with the definition's
     * name. Nothing without adopt (another with the same name is no
     * conflict), or while a create whose answer was lost is unresolved
     * (createOnce looks for that one by its marker).
     */
    private adoptable(): any {
        if (!this.definition.adopt || this.state.create_sent != null) return undefined;
        const name = this.definition.name;
        const named = listAll(KBS, "knowledge_bases").filter((k: any) => k.name === name);
        if (named.length > 1) {
            throw new Error(`${named.length} knowledge bases are named ${name}; adopt: true can't tell which one to use`);
        }
        return named[0];
    }

    override create(): void {
        const d = this.definition;
        const what = `knowledge base ${d.name}`;
        let pending = false;
        const { resource, existing } = ensureOwned<any>({
            what,
            find: () => this.adoptable(),
            create: () => {
                const body = this.createBody();
                // Found by the marker tag, a knowledge base is this instance's own.
                const made = createOnce(this.state, {
                    what,
                    ...this.lookup(),
                    adopt: false,
                    post: () => field(request("POST", KBS, body), "knowledge_base", "POST", KBS),
                });
                pending = made.pending;
                return made.resource ?? {};
            },
            owner: this.marker(),
            ownerOf: (k) => (Array.isArray(k.tags) ? k.tags : []).find((g: string) => g === this.marker()),
            adopt: d.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        // When unknown yet whether a create whose answer was lost made it,
        // the readiness check looks for it.
        if (pending) return;
        this.remember(resource);
        if (existing) {
            this.state.existing = existing;
            this.state.marker = undefined; // its tags are its owner's
            this.state.database_created = undefined;
            cli.output(`Adopted knowledge base ${d.name} (${this.state.id}); Monk won't change or delete it, nor its database`);
            return;
        }
        this.state.existing = undefined;
        this.state.database_created = !d.database_id;
        cli.output(`Created knowledge base ${d.name} (${this.state.id})`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `knowledge base ${this.definition.name}`, "update")) return;
        if (!this.state.id) {
            this.create();
            return;
        }
        const d = this.definition;
        const path = `${KBS}/${this.state.id}`;
        const got = this.fetch();
        if (!got) {
            this.recreate();
            return;
        }
        this.refuseFixedChanges(got.kb);
        const body: any = { uuid: this.state.id, name: d.name, tags: this.tags() };
        if (d.project_id) body.project_id = d.project_id;
        let kb: any;
        try {
            kb = field(request("PUT", path, body), "knowledge_base", "PUT", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            this.recreate();
            return;
        }
        this.remember(kb);
        this.syncSources(kb);
        cli.output(`Updated knowledge base ${d.name}`);
    }

    /**
     * Adds the defined data sources it lacks, deletes the others, and
     * indexes sources that never were. Whether to index is read from
     * DigitalOcean, so an update that failed between adding a source and
     * indexing it indexes it when it runs again.
     */
    private syncSources(kb: any): void {
        if (this.definition.data_sources === undefined) return;
        const path = `${KBS}/${this.state.id}/data_sources`;
        const want = this.sources();
        const wantKeys = want.map(sourceKey);
        let have = listAll(path, "knowledge_base_data_sources");
        const haveKeys = have.map(sourceKey);
        let changed = false;
        want.forEach((s, i) => {
            if (haveKeys.includes(wantKeys[i])) return;
            request("POST", path, { knowledge_base_uuid: this.state.id, ...s });
            cli.output(`Added data source ${wantKeys[i]}`);
            changed = true;
        });
        for (const s of have) {
            if (wantKeys.includes(sourceKey(s))) continue;
            deleteIfExists(() => request("DELETE", `${path}/${s.uuid}`));
            cli.output(`Deleted data source ${sourceKey(s)}`);
        }
        if (changed) have = listAll(path, "knowledge_base_data_sources");
        const unindexed = have.filter((s: any) => !s.last_datasource_indexing_job).map((s: any) => s.uuid);
        const running = ["INDEX_JOB_STATUS_PENDING", "INDEX_JOB_STATUS_IN_PROGRESS"].includes(kb.last_indexing_job?.status);
        // Only the new sources are indexed: indexing all of them again costs embedding tokens.
        if (unindexed.length > 0 && !running) this.reindex(unindexed);
    }

    /**
     * Creates the knowledge base again after it was deleted outside Monk.
     * The OpenSearch database DigitalOcean made for the old one bills on,
     * so it goes as on delete.
     */
    private recreate(): void {
        cli.output(`Knowledge base ${this.state.id} is gone; creating it again`);
        this.deleteDatabase(this.state.database_created ? this.state.database_id : undefined, [this.state.id!]);
        this.state.database_id = undefined;
        this.state.database_created = undefined;
        this.state.id = undefined;
        this.state.database_status = undefined;
        this.state.indexing = undefined;
        this.state.marker = undefined; // the new one gets its own tag
        clearPending(this.state);
        this.create();
    }

    /** Fails on a change to what a knowledge base can't change once made. */
    private refuseFixedChanges(kb: any): void {
        const d = this.definition;
        const changed: string[] = [];
        if (kb.region && kb.region !== d.region) changed.push(`region (it is ${kb.region})`);
        if (d.database_id && kb.database_id && kb.database_id !== d.database_id) changed.push(`database_id (it is ${kb.database_id})`);
        const model = this.model();
        if (kb.embedding_model_uuid && kb.embedding_model_uuid !== model) changed.push(`embedding_model`);
        if (changed.length > 0) {
            throw new Error(`a knowledge base's ${changed.join(", ")} can't change; delete and create it again`);
        }
    }

    private reindex(sources?: string[]): void {
        const body: any = { knowledge_base_uuid: this.state.id };
        if (sources?.length) body.data_source_uuids = sources;
        const resp = request("POST", "/v2/gen-ai/indexing_jobs", body);
        const job = resp?.job;
        if (job?.status) this.state.indexing = short(job.status, "INDEX_JOB_STATUS_");
        cli.output(`Indexing knowledge base ${this.definition.name}`);
    }

    /**
     * Every knowledge base with this instance's marker tag: a create whose
     * answer was lost, sent again, may have made more than one. While such
     * a create is pending they are looked for a while (what isn't found now
     * is left behind).
     */
    private ownKbs(): any[] {
        if (this.state.create_sent != null) return findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        if (!this.state.marker) return [];
        return this.lookup().find() as any[];
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `knowledge base ${this.state.name ?? this.definition.name}`, "delete")) {
            this.state.id = undefined;
            this.state.database_id = undefined;
            this.state.database_status = undefined;
            this.state.indexing = undefined;
            this.state.existing = undefined;
            return;
        }
        const all = this.ownKbs();
        clearPending(this.state);
        if (!this.state.id && all.length > 0) {
            this.remember(all[0]);
            this.state.database_created = !this.definition.database_id;
        }
        if (!this.state.id) {
            cli.output("No knowledge base to delete");
            return;
        }
        // Its own, and any other a lost create made, each with the database
        // DigitalOcean made for it.
        const dbs = new Map<string, string | undefined>([[this.state.id, this.state.database_created ? this.state.database_id : undefined]]);
        for (const k of all) {
            if (!dbs.has(k.uuid)) dbs.set(k.uuid, this.definition.database_id ? undefined : k.database_id);
        }
        const ids = [...dbs.keys()];
        for (const [id, db] of dbs) {
            const gone = !deleteIfExists(() => request("DELETE", `${KBS}/${id}`));
            const name = id === this.state.id ? this.state.name : id;
            cli.output(gone ? `Knowledge base ${name} not found (already deleted)` : `Deleted knowledge base ${name}`);
            this.deleteDatabase(db, ids);
        }
        this.state.id = undefined;
        this.state.database_id = undefined;
        this.state.database_created = undefined;
        this.state.database_status = undefined;
        this.state.indexing = undefined;
    }

    /**
     * DigitalOcean doesn't delete the OpenSearch database it made for a
     * knowledge base (db) along with it, and the database bills on. It is
     * deleted here, unless keep_database, or a knowledge base other than
     * the deleted ones (deleted: their UUIDs) uses it.
     */
    private deleteDatabase(db: string | undefined, deleted: string[]): void {
        if (!db) return;
        if (this.definition.keep_database) {
            cli.output(`Keeping OpenSearch database ${db} (keep_database)`);
            return;
        }
        const users = listAll(KBS, "knowledge_bases").filter((k: any) => k.database_id === db && !deleted.includes(k.uuid));
        if (users.length > 0) {
            cli.output(`Keeping OpenSearch database ${db}: knowledge base ${users[0].name} uses it`);
            return;
        }
        const gone = !deleteIfExists(() => request("DELETE", `/v2/databases/${db}`));
        cli.output(gone ? `OpenSearch database ${db} not found (already deleted)` : `Deleted OpenSearch database ${db}`);
    }

    override checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // A create whose answer was lost: only looks for it by its tag;
            // a create is sent again only by an update. What a check that
            // isn't ready changes isn't kept, so until one is, each check
            // finds it again.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Knowledge base ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(found[0]);
            this.state.database_created = !this.definition.database_id;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        const got = this.fetch();
        if (!got) throw new Error(`knowledge base ${this.state.id} not found`);
        this.remember(got.kb, got.database_status);
        const db = got.database_status;
        if (db && db !== "ONLINE") {
            cli.output(`Knowledge base ${this.state.name}: database is ${db.toLowerCase()}`);
            return false;
        }
        if (this.state.indexing === "failed") {
            cli.output(`Knowledge base ${this.state.name}: the last indexing job failed`);
        }
        return true;
    }

    /** Shows the knowledge base and its database's status */
    @action()
    get(_args?: Args): void {
        if (!this.state.id) throw new Error("No knowledge base yet");
        cli.output(JSON.stringify(this.fetch() ?? null, null, 2));
    }

    /** Lists the embedding models a knowledge base can use */
    @action()
    models(_args?: Args): void {
        for (const m of listAll("/v2/gen-ai/models?usecases=MODEL_USECASE_KNOWLEDGEBASE", "models")) {
            cli.output(`${m.uuid}\t${m.inference_name || "-"}\t${m.name}`);
        }
    }

    /** Lists the knowledge base's data sources and their indexing status */
    @action()
    dataSources(_args?: Args): void {
        if (!this.state.id) throw new Error("No knowledge base yet");
        for (const s of listAll(`${KBS}/${this.state.id}/data_sources`, "knowledge_base_data_sources")) {
            const st = s.last_datasource_indexing_job?.status;
            cli.output(`${s.uuid}\t${sourceKey(s)}${st ? `\t${short(st, "DATA_SOURCE_STATUS_")}` : ""}`);
        }
    }

    /** Indexes all of the knowledge base's data sources again (costs embedding tokens) */
    @action()
    reindexNow(_args?: Args): void {
        if (!this.state.id) throw new Error("No knowledge base yet");
        if (this.state.existing) throw new Error(`Knowledge base ${this.state.name} was adopted (adopt: true); Monk doesn't index it`);
        this.reindex();
    }
}
