import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, ensureOwned, leaveAdopted, ownerLabel, OWNER_LABEL } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, removeSecret, Created, FindCreated, PendingCreate } from "monkec/digitalocean";
import {
    DatabaseEngine,
    DatabaseRegion,
    DatabaseSize,
    DatabaseStatus,
    validateDatabaseEngine,
    validateDatabaseRegion,
    validateDatabaseSize
} from "./common.ts";
import cli from "cli";
import secret from "secret";

// ownership: the cluster carries the tag monk-owner:<ownerLabel(path)>, as
// DigitalOcean tags take only letters, digits, ":", "-" and "_" (not
// OWNER_TAG=path). Clusters older versions made carry none, and stay the
// entity's own by ownedBefore; the tag isn't added to them later, since
// DigitalOcean takes a cluster's tags only on create (no update API has
// them, and the tag-resources API documents no "database" resource type).

/** The prefix of the owner tag: OWNER_LABEL and a colon. */
const OWNER_TAG_PREFIX = `${OWNER_LABEL}:`;

/** The owner a cluster's tags name, if one does. */
function ownerOf(tags: unknown): string | undefined {
    if (!Array.isArray(tags)) return undefined;
    const t = tags.find((x) => typeof x === "string" && x.startsWith(OWNER_TAG_PREFIX));
    return t ? t.slice(OWNER_TAG_PREFIX.length) : undefined;
}

/** Tags without the owner tag, as a definition names them. */
function userTags(tags: unknown): string[] {
    return Array.isArray(tags) ? tags.filter((x) => !(typeof x === "string" && x.startsWith(OWNER_TAG_PREFIX))) : [];
}

/** A connection URI without the password in it. */
function withoutPassword(uri: string | undefined): string | undefined {
    return uri ? uri.replace(/\/\/([^:@\/]+):[^@\/]*@/, "//$1@") : uri;
}

/**
 * Defines the immutable configuration properties for a DigitalOcean Database entity.
 */
export interface DatabaseDefinition {
    /**
     * Database cluster name
     * @description Name of the database cluster (3-63 characters, alphanumeric and hyphens only)
     */
    name: string;

    /**
     * Database engine type
     * @description The database engine to use (mysql, pg, valkey, mongodb, kafka, opensearch)
     */
    engine: DatabaseEngine;

    /**
     * Database engine version
     * @description Version of the database engine (optional, uses latest if not specified)
     */
    version?: string;

    /**
     * Number of nodes in the cluster
     * @description Number of nodes for the database cluster (1 for single node, 2+ for cluster)
     * @minimum 1
     * @maximum 10
     */
    num_nodes: number;

    /**
     * Database region
     * @description The DigitalOcean region where the database will be created
     */
    region: DatabaseRegion;

    /**
     * Database size
     * @description The size/performance tier of the database cluster
     */
    size: DatabaseSize;

    /**
     * Optional tags for the database
     * @description Tags to apply to the database cluster
     */
    tags?: string[];

    /**
     * Private networking VPC UUID
     * @description VPC UUID for private networking (optional)
     */
    private_network_uuid?: string;

    /**
     * Additional storage in MiB
     * @description Additional storage added to the cluster, in MiB. If not set, no additional storage is added beyond the base amount from the size.
     */
    storage_size_mib?: number;

    /**
     * Project ID
     * @description The ID of the project that the database cluster is assigned to. If excluded, it will be assigned to your default project.
     */
    project_id?: string;

    /**
     * @description Secret to write the admin password to. When set (or
     * uri_secret_ref is), the password is no longer kept in state; list it
     * in permitted-secrets
     */
    password_secret_ref?: string;

    /**
     * @description Secret to write the public connection URI (with the
     * password) to; list it in permitted-secrets
     */
    uri_secret_ref?: string;

    /**
     * @description Use a cluster of this name that someone else made, as it
     * is: Monk never resizes, changes or deletes it, and its costs are 0.
     * Without it, such a cluster is refused
     */
    adopt?: boolean;
}

/**
 * Represents the mutable runtime state of a DigitalOcean Database.
 */
export interface DigitalOceanDatabaseState extends PendingCreate {
    /**
     * @description Whether the cluster is adopted (someone else's, used as it
     * is): never resized, changed or deleted
     */
    existing?: boolean;

    /**
     * Database cluster ID
     */
    id?: string;

    /**
     * Database cluster name
     */
    name?: string;

    /**
     * Database engine
     */
    engine?: string;

    /**
     * Database version
     */
    version?: string;

    /**
     * Current status of the database
     */
    status?: DatabaseStatus;

    /**
     * Number of nodes
     */
    num_nodes?: number;

    /**
     * Database region
     */
    region?: string;

    /**
     * Database size
     */
    size?: string;

    /**
     * Additional storage in MiB
     */
    storage_size_mib?: number;

    /**
     * Database connection details (public)
     */
    connection_uri?: string;
    /** @description Deprecated: set password_secret_ref to keep the password in a secret instead */
    connection_password?: string;
    /** @description Secret holding the admin password, when password_secret_ref is set */
    password_secret?: string;
    /** @description Secret holding the connection URI, when uri_secret_ref is set */
    uri_secret?: string;
    connection_host?: string;
    connection_port?: number;
    connection_user?: string;
    connection_database?: string;
    connection_ssl?: boolean;

    /**
     * Private connection details
     */
    private_connection_uri?: string;
    private_connection_host?: string;
    private_connection_port?: number;

    /**
     * Standby connection details (multi-node clusters)
     */
    standby_connection_host?: string;
    standby_connection_port?: number;

    /**
     * Creation timestamp
     */
    created_at?: string;

    /**
     * Semantic version (e.g., "16.4" vs "16")
     */
    semantic_version?: string;

    /**
     * Tags applied to the database
     */
    tags?: string[];
}

/**
 * @description DigitalOcean Database entity.
 * Creates and manages DigitalOcean managed database clusters.
 * Supports PostgreSQL, MySQL, Redis, MongoDB, and Kafka engines.
 *
 * A cluster of the same name that this entity didn't make is refused,
 * unless `adopt: true`: then it is used as it is, never resized, changed
 * or deleted, and costs 0. The clusters it makes carry the tag
 * `monk-owner:<hash of the instance path>`.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: the admin password to password_secret_ref and the connection
 *   URI to uri_secret_ref, when set. Without either, both stay in plain
 *   text in state (deprecated); set them
 * 
 * ## State Fields for Composition
 * - `state.id` - Database cluster UUID
 * - `state.host` - Database hostname for connections
 * - `state.port` - Database port
 * - `state.status` - Cluster status (online, creating, etc.)
 * 
 * ## Composing with Other Entities
 * Works with:
 * - `digitalocean/database-user` - Create additional database users
 * - `digitalocean/database-db` - Create databases within the cluster
 */
export class Database extends MonkEntity<
    DatabaseDefinition,
    DigitalOceanDatabaseState
> {
    static readonly readiness = { period: 15, initialDelay: 5, attempts: 40 };

    private clusterPath(id: string = this.state.id!): string {
        return `/v2/databases/${id}`;
    }

    /** The cluster with id, as DigitalOcean has it; throws if it can't be read. */
    private getCluster(id: string = this.state.id!): any {
        const path = this.clusterPath(id);
        return field(request("GET", path), "database", "GET", path);
    }

    /**
     * Refuses an action that changes the cluster when it existed before
     * this entity: it is someone else's, and is never changed.
     */
    private refuseIfAdopted(what: string): void {
        if (this.state.existing) {
            throw new Error(`Database cluster ${this.state.name || this.state.id} existed before this entity; it is not changed, so ${what} is refused`);
        }
    }

    /**
     * Updates aren't skipped while a create whose answer was lost is
     * pending: the update is what looks for it (and sends it again).
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }

    /** This entity's owner marker, the value of its owner tag. */
    private owner(): string {
        return ownerLabel(this.path);
    }

    /**
     * How a create whose answer was lost is found: by name, carrying this
     * entity's owner tag (the create sends it).
     */
    private lookup(): FindCreated<any> {
        return {
            find: () => this.findExistingDatabase(),
            owned: (db: any) => ownerOf(db.tags) === this.owner(),
        };
    }

    /** The body of the create, without the fields the definition leaves out. */
    private createRequest(): any {
        const req: any = {
            name: this.definition.name,
            engine: validateDatabaseEngine(this.definition.engine),
            version: this.definition.version,
            region: validateDatabaseRegion(this.definition.region),
            size: validateDatabaseSize(this.definition.size),
            num_nodes: this.definition.num_nodes,
            tags: [...userTags(this.definition.tags), `${OWNER_TAG_PREFIX}${this.owner()}`],
            private_network_uuid: this.definition.private_network_uuid,
            storage_size_mib: this.definition.storage_size_mib,
            project_id: this.definition.project_id,
        };
        for (const k of Object.keys(req)) if (req[k] === undefined) delete req[k];
        return req;
    }

    create(): void {
        cli.output(`Creating DigitalOcean database cluster: ${this.definition.name}`);
        const body = this.createRequest();
        const what = `database cluster ${this.definition.name}`;
        // A cluster by this name that isn't this entity's is refused, or used
        // as it is with adopt: true (a failed lookup fails the create). A
        // create whose answer is lost is looked for by its owner tag, and
        // left pending for the readiness check while it can't be told.
        const sent: { made?: Created<any> } = {};
        const send = (): any => {
            sent.made = createOnce(this.state, {
                what,
                ...this.lookup(),
                post: () => field(request("POST", "/v2/databases", body), "database", "POST", "/v2/databases"),
                adopt: false,
            });
            return sent.made.resource ?? {};
        };
        let found: any;
        let existing = false;
        if (this.state.create_sent != null) {
            send();
        } else {
            ({ resource: found, existing } = ensureOwned<any>({
                find: () => this.findExistingDatabase(),
                create: send,
                ownerOf: (db) => ownerOf(db.tags),
                owner: this.owner(),
                adopt: this.definition.adopt,
                // A cluster an older version made carries no owner tag.
                ownedBefore: !!this.state.id && !this.state.existing,
                what,
            }));
        }
        if (sent.made?.pending) return;
        this.state.existing = existing || undefined;
        this.updateStateFromDatabase(sent.made?.resource ?? found);
        cli.output(existing
            ? `Database cluster ${this.definition.name} is adopted: used as it is, never resized or deleted`
            : `Database cluster ${this.state.id}: creation initiated`);
    }

    update(): void {
        if (this.state.create_sent != null || !this.state.id) {
            this.create();
            return;
        }

        if (leaveAdopted(this.state.existing, `database cluster ${this.state.name || this.state.id}`, "update")) return;

        cli.output(`Checking for DigitalOcean database cluster updates: ${this.state.id}`);
        this.refuseFixedChanges();

        let hasUpdates = false;

        // Check if size, node count, or storage changed — all go through resize endpoint
        const sizeChanged = this.definition.size !== this.state.size;
        const nodesChanged = this.definition.num_nodes !== this.state.num_nodes;
        const storageChanged = this.definition.storage_size_mib !== undefined
            && this.definition.storage_size_mib !== this.state.storage_size_mib;

        if (sizeChanged || nodesChanged || storageChanged) {
            const resizeReq: any = {
                size: validateDatabaseSize(this.definition.size),
                num_nodes: this.definition.num_nodes,
            };
            if (this.definition.storage_size_mib !== undefined) {
                resizeReq.storage_size_mib = this.definition.storage_size_mib;
            }

            const changes: string[] = [];
            if (sizeChanged) changes.push(`size -> ${this.definition.size}`);
            if (nodesChanged) changes.push(`nodes -> ${this.definition.num_nodes}`);
            if (storageChanged) changes.push(`storage -> ${this.definition.storage_size_mib} MiB`);
            cli.output(`Resizing database cluster: ${changes.join(', ')}`);

            // PUT sets the size, so sending it again is harmless.
            request("PUT", `${this.clusterPath()}/resize`, resizeReq);
            cli.output(`Database cluster resize initiated`);
            hasUpdates = true;
        }

        // Tags cannot be updated via API for DigitalOcean databases
        if (JSON.stringify(userTags(this.definition.tags)) !== JSON.stringify(userTags(this.state.tags))) {
            cli.output(`Note: tags cannot be updated for existing DigitalOcean database clusters`);
            cli.output(`   Current tags will remain: ${userTags(this.state.tags).join(', ')}`);
        }

        if (!hasUpdates) {
            cli.output("No supported changes detected, skipping update");
            return;
        }

        // The resize takes minutes; readiness waits for the cluster to be
        // online again.
        this.updateStateFromDatabase(this.getCluster());
        cli.output(`Database cluster status: ${this.state.status}; readiness waits for it to be online`);
    }

    /**
     * Throws when the definition changes what a cluster keeps for life:
     * its name, engine or region. They are compared with what DigitalOcean
     * answered for the cluster, which state keeps. A cluster that existed
     * before is never changed, so it isn't checked. Not compared, so a change
     * is ignored: version (DigitalOcean answers "18.0" to the create and "18"
     * later), private_network_uuid and project_id (not in state).
     */
    private refuseFixedChanges(): void {
        if (this.state.existing) return;
        // DigitalOcean answers "redis" for older clusters; the entity sends "valkey".
        const engine = (e: string | undefined) => (e === "redis" ? "valkey" : e);
        const fixed: [string, string | undefined, string | undefined][] = [
            ["name", this.definition.name, this.state.name],
            ["engine", engine(this.definition.engine), engine(this.state.engine)],
            ["region", this.definition.region, this.state.region],
        ];
        const changed = fixed.filter(([, want, has]) => want !== undefined && has !== undefined && String(want) !== String(has));
        if (changed.length > 0) {
            const what = changed.map(([k, want, has]) => `${k} ${has} -> ${want}`).join(", ");
            throw new Error(`Database cluster ${this.state.name} can't change ${what}: ` +
                "make a new cluster (a new entity, or delete this one and create it again)");
        }
    }

    delete(): void {
        // Clusters a create whose answer was lost made, looked for a while:
        // what isn't found now is left behind.
        let lost = 0;
        for (const db of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (db.id === this.state.id) continue;
            deleteIfExists(() => request("DELETE", this.clusterPath(db.id)));
            lost++;
            cli.output(`Deleted database cluster ${db.name} (${db.id}), which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.id) {
            if (lost === 0) cli.output("No database ID in state, nothing to delete");
            return;
        }

        const what = `database cluster ${this.state.name || this.state.id}`;
        const existing = !!this.state.existing;
        if (leaveAdopted(existing, what, "delete")) {
            // Adopted: the cluster stays as it is; only state is cleared.
        } else if (deleteIfExists(() => request("DELETE", this.clusterPath()))) {
            cli.output(`Deleted ${what}`);
        } else {
            cli.output(`The ${what} was already deleted`);
        }

        // Clear state after successful deletion
        this.state.id = undefined;
        this.state.status = undefined;
        this.state.connection_uri = undefined;
        this.state.connection_password = undefined;
        this.state.connection_host = undefined;
        this.state.connection_port = undefined;
        this.state.connection_user = undefined;
        this.state.connection_database = undefined;
        this.state.connection_ssl = undefined;
        this.state.private_connection_uri = undefined;
        this.state.private_connection_host = undefined;
        this.state.private_connection_port = undefined;
        this.state.standby_connection_host = undefined;
        this.state.standby_connection_port = undefined;
        this.state.storage_size_mib = undefined;
        this.state.semantic_version = undefined;

        // The secrets go with the cluster; a cluster that existed before stays, and they with it.
        if (!existing) {
            for (const name of [this.state.password_secret, this.state.uri_secret]) removeSecret(name);
        }
        this.state.password_secret = undefined;
        this.state.uri_secret = undefined;
        this.state.existing = undefined;
    }

    checkReadiness(): boolean {
        if (this.state.create_sent != null) {
            // Only looks: a create is sent again only by an update.
            let found: any[];
            try {
                found = findPending(this.state, this.lookup());
            } catch (_e) {
                return false;
            }
            if (found.length === 0) {
                cli.output(`Database cluster ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.state.existing = undefined;
            this.updateStateFromDatabase(found[0]);
            clearPending(this.state);
        }
        if (!this.state.id) {
            return false;
        }

        let database: any;
        try {
            database = this.getCluster();
        } catch (error) {
            if (httpFailure(error)?.status === 404) {
                throw new Error(`Database cluster ${this.state.name || ""} (${this.state.id}) not found: it was deleted outside this entity`);
            }
            // Anything else may pass: the next check looks again.
            cli.output(`Could not check database readiness: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
        this.updateStateFromDatabase(database);
        const isReady = this.state.status === "online";
        cli.output(isReady
            ? `Database cluster ${this.state.id} is ready`
            : `Database cluster ${this.state.id} status: ${this.state.status}`);
        return isReady;
    }

    checkLiveness(): boolean {
        return this.checkReadiness();
    }

    /**
     * Get current database information
     */
    @action("getDatabase")
    getDatabase(_args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }

        try {
            const response = request("GET", `/v2/databases/${this.state.id}`);
            
            if (response.database) {
                this.updateStateFromDatabase(response.database);
                
                const db = response.database;
                cli.output(`Database Information:`);
                cli.output(`   ID: ${db.id}`);
                cli.output(`   Name: ${db.name}`);
                cli.output(`   Engine: ${db.engine} v${db.semantic_version || db.version}`);
                cli.output(`   Status: ${db.status}`);
                cli.output(`   Region: ${db.region}`);
                cli.output(`   Size: ${db.size}`);
                cli.output(`   Nodes: ${db.num_nodes}`);
                if (db.storage_size_mib) {
                    cli.output(`   Storage: ${db.storage_size_mib} MiB`);
                }
                cli.output(`   Created: ${db.created_at}`);

                if (this.state.connection_host) {
                    cli.output(`\nConnection Details:`);
                    cli.output(`   Host: ${this.state.connection_host}`);
                    cli.output(`   Port: ${this.state.connection_port}`);
                    cli.output(`   User: ${this.state.connection_user}`);
                    cli.output(`   SSL: ${this.state.connection_ssl ? 'enabled' : 'disabled'}`);
                }
                if (this.state.private_connection_host) {
                    cli.output(`\nPrivate Connection:`);
                    cli.output(`   Host: ${this.state.private_connection_host}`);
                    cli.output(`   Port: ${this.state.private_connection_port}`);
                }
                if (this.state.standby_connection_host) {
                    cli.output(`\nStandby Connection:`);
                    cli.output(`   Host: ${this.state.standby_connection_host}`);
                    cli.output(`   Port: ${this.state.standby_connection_port}`);
                }
            } else {
                throw new Error("Database not found");
            }
        } catch (error) {
            throw new Error(`Failed to get database info: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * List all databases for users in the cluster
     */
    @action("listDatabases")
    listDatabases(_args: Args): string {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }

        try {
            const path = `${this.clusterPath()}/dbs`;
            const databases = field(request("GET", path), "dbs", "GET", path);
            
            cli.output(`Databases in cluster "${this.state.name}" (${databases.length} total):`);
            
            if (databases.length === 0) {
                cli.output("   No databases found");
            } else {
                databases.forEach((db: any, index: number) => {
                    cli.output(`   ${index + 1}. ${db.name}`);
                });
            }
            
            cli.output(`\nCluster ID: ${this.state.id}`);
            cli.output(`Engine: ${this.state.engine}`);
            
            // Return formatted string
            let result = `Databases in cluster "${this.state.name}" (${databases.length} total):\n`;
            
            if (databases.length === 0) {
                result += "   No databases found\n";
            } else {
                databases.forEach((db: any, index: number) => {
                    result += `   ${index + 1}. ${db.name}\n`;
                });
            }
            
            result += `\nCluster ID: ${this.state.id}\n`;
            result += `Engine: ${this.state.engine}`;
            
            return result;
        } catch (error) {
            throw new Error(`Failed to list databases: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Create a new database within the cluster
     */
    @action("createDatabase")
    createDatabase(args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }
        this.refuseIfAdopted("adding a database to it");

        const dbName = args.db_name;
        if (!dbName) {
            throw new Error("Database name is required (use --db_name=your_database_name)");
        }

        try {
            request("POST", `/v2/databases/${this.state.id}/dbs`, {
                name: dbName
            });
            
            cli.output(`Created database "${dbName}"`);
            cli.output(`   Cluster: ${this.state.name}`);
            cli.output(`   Engine: ${this.state.engine}`);
            cli.output(`   Cluster ID: ${this.state.id}`);
        } catch (error) {
            throw new Error(`Failed to create database: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Delete a database from the cluster
     */
    @action("deleteDatabase")
    deleteDatabase(args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }
        this.refuseIfAdopted("deleting a database from it");

        const dbName = args.db_name;
        if (!dbName) {
            throw new Error("Database name is required (use --db_name=your_database_name)");
        }

        try {
            request("DELETE", `/v2/databases/${this.state.id}/dbs/${dbName}`);
            
            cli.output(`Deleted database "${dbName}"`);
            cli.output(`   Cluster: ${this.state.name}`);
            cli.output(`   Cluster ID: ${this.state.id}`);
        } catch (error) {
            throw new Error(`Failed to delete database: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Get database connection information
     */
    @action("getConnectionInfo")
    getConnectionInfo(_args: Args): void {
        if (!this.state.connection_host) {
            throw new Error("No connection information available");
        }

        cli.output(`Connection Information for "${this.state.name}":`);
        cli.output(`   Engine: ${this.state.engine}`);
        cli.output(`   Host: ${this.state.connection_host}`);
        cli.output(`   Port: ${this.state.connection_port}`);
        cli.output(`   User: ${this.state.connection_user}`);
        cli.output(`   Database: ${this.state.connection_database}`);
        cli.output(`   SSL: ${this.state.connection_ssl ? 'enabled' : 'disabled'}`);

        // Never the password itself: say where it is.
        if (this.state.password_secret) {
            cli.output(`   Password: in secret ${this.state.password_secret}`);
        } else if (this.state.connection_password) {
            cli.output(`   Password: in this entity's state (connection_password); set password_secret_ref to keep it in a secret`);
        } else if (this.definition.password_secret_ref) {
            cli.output(`   Password: not known; DigitalOcean sent none (the token needs the database:view_credentials scope), so secret ${this.definition.password_secret_ref} was not written`);
        }
        if (this.state.uri_secret) {
            cli.output(`   Connection URI (with the password): in secret ${this.state.uri_secret}`);
        }
        const uri = withoutPassword(this.state.connection_uri);
        if (uri) {
            cli.output(`   Connection URI (without the password): ${uri}`);
        }
    }

    /**
     * Resize database cluster
     */
    @action("resizeCluster")
    resizeCluster(args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }
        this.refuseIfAdopted("resizing it");

        const newSize = args.size;
        const newNodeCount = args.num_nodes;
        const newStorage = args.storage_size_mib;

        if (!newSize && !newNodeCount && !newStorage) {
            throw new Error("At least one parameter required: --size=db-s-2vcpu-4gb, --num_nodes=3, or --storage_size_mib=61440");
        }

        const resizeRequest: any = {
            size: newSize || this.state.size,
            num_nodes: newNodeCount ? parseInt(newNodeCount) : this.state.num_nodes,
        };
        if (newStorage) {
            resizeRequest.storage_size_mib = parseInt(newStorage);
        }

        try {
            cli.output(`Resizing database cluster...`);
            cli.output(`   Current: ${this.state.size} with ${this.state.num_nodes} nodes`);
            cli.output(`   New: ${resizeRequest.size} with ${resizeRequest.num_nodes} nodes`);
            if (resizeRequest.storage_size_mib) {
                cli.output(`   Storage: ${resizeRequest.storage_size_mib} MiB`);
            }

            request("PUT", `/v2/databases/${this.state.id}/resize`, resizeRequest);

            cli.output(`Database cluster resize initiated`);
            cli.output(`This operation may take several minutes to complete`);
            cli.output(`   Use 'monk do <entity>/get-database' to check status`);
        } catch (error) {
            throw new Error(`Failed to resize database cluster: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    // ==================== BACKUP & RESTORE ACTIONS ====================

    /**
     * Get backup configuration and status for the database cluster.
     * DigitalOcean managed databases have automatic daily backups with 7-day retention.
     */
    @action("get-backup-info")
    getBackupInfo(_args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }

        cli.output(`Backup Information for "${this.state.name}":`);
        cli.output(`   Cluster ID: ${this.state.id}`);
        cli.output(`   Engine: ${this.state.engine} v${this.state.version}`);
        cli.output(`\nBackup Configuration:`);
        cli.output(`   Automatic Backups: Enabled (always on)`);
        cli.output(`   Backup Frequency: Daily`);
        cli.output(`   Retention Period: 7 days`);
        cli.output(`   Backup Window: Managed by DigitalOcean`);
        
        // Check engine-specific PITR support
        const supportsPitr = this.state.engine === "pg" || this.state.engine === "mysql";
        cli.output(`\nPoint-in-Time Recovery (PITR):`);
        if (supportsPitr) {
            cli.output(`   Status: Supported`);
            cli.output(`   Recovery Window: Up to 7 days`);
            cli.output(`   Note: Use restore action with restore_time parameter`);
        } else {
            cli.output(`   Status: Not supported for ${this.state.engine}`);
            cli.output(`   Note: Only PostgreSQL and MySQL support PITR`);
        }
        
        cli.output(`\nRestore Options:`);
        cli.output(`   Fork from backup: Creates a new cluster from backup`);
        cli.output(`   In-place restore: Not supported (use fork instead)`);
        
        cli.output(`\nUse 'list-backups' to see available backup points`);
    }

    /**
     * List all available backups for the database cluster.
     * Returns backup timestamps that can be used for restore operations.
     */
    @action("list-backups")
    listBackups(_args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }

        try {
            const path = `${this.clusterPath()}/backups`;
            const backups = field(request("GET", path), "backups", "GET", path);
            
            cli.output(`Available Backups for "${this.state.name}":`);
            cli.output(`   Cluster ID: ${this.state.id}`);
            cli.output(`   Engine: ${this.state.engine}`);
            cli.output(`   Total Backups: ${backups.length}`);
            cli.output(``);
            
            if (backups.length === 0) {
                cli.output(`   No backups found yet.`);
                cli.output(`   Note: First backup may take up to 24 hours after cluster creation.`);
            } else {
                cli.output(`Backup List:`);
                backups.forEach((backup: any, index: number) => {
                    const createdAt = backup.created_at || "Unknown";
                    const sizeGb = backup.size_gigabytes ? `${backup.size_gigabytes} GB` : "N/A";
                    cli.output(`   ${index + 1}. Created: ${createdAt}`);
                    cli.output(`      Size: ${sizeGb}`);
                    if (index < backups.length - 1) {
                        cli.output(``);
                    }
                });
            }
            
            cli.output(`\nTo restore from a backup, use:`);
            cli.output(`   monk do <entity>/restore --new_cluster_name=<name> --backup_created_at=<timestamp>`);
        } catch (error) {
            throw new Error(`Failed to list backups: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Get details of a specific backup by timestamp.
     * @param backup_created_at - The timestamp of the backup (from list-backups)
     */
    @action("describe-backup")
    describeBackup(args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }

        const backupCreatedAt = args.backup_created_at;
        if (!backupCreatedAt) {
            throw new Error("backup_created_at is required (use --backup_created_at=2024-01-15T00:00:00Z)");
        }

        try {
            const path = `${this.clusterPath()}/backups`;
            const backups = field(request("GET", path), "backups", "GET", path);
            
            // Find the specific backup by timestamp
            const backup = backups.find((b: any) => b.created_at === backupCreatedAt);
            
            if (!backup) {
                cli.output(`Backup not found with timestamp: ${backupCreatedAt}`);
                cli.output(`\nUse 'list-backups' to see available backup timestamps`);
                return;
            }
            
            cli.output(`Backup Details:`);
            cli.output(`   Cluster: ${this.state.name}`);
            cli.output(`   Cluster ID: ${this.state.id}`);
            cli.output(`   Engine: ${this.state.engine} v${this.state.version}`);
            cli.output(``);
            cli.output(`Backup Information:`);
            cli.output(`   Created At: ${backup.created_at}`);
            cli.output(`   Size: ${backup.size_gigabytes ? `${backup.size_gigabytes} GB` : 'N/A'}`);
            
            cli.output(`\nTo restore this backup:`);
            cli.output(`   monk do <entity>/restore --new_cluster_name=my-restored-db --backup_created_at=${backupCreatedAt}`);
        } catch (error) {
            throw new Error(`Failed to describe backup: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * Restore (fork) a new database cluster from a backup.
     * This creates a NEW cluster - it does not restore in-place.
     * 
     * @param new_cluster_name - Name for the new forked cluster (required)
     * @param backup_created_at - Backup timestamp for exact backup restore (optional for PITR engines)
     * @param restore_time - Point-in-time to restore to (ISO 8601, only for pg/mysql)
     * @param size - Size for new cluster (optional, defaults to source size)
     * @param num_nodes - Number of nodes for new cluster (optional, defaults to 1)
     * @param region - Region for new cluster (optional, defaults to source region)
     */
    @action("restore")
    restore(args: Args): void {
        if (!this.state.id) {
            throw new Error("No database ID available");
        }
        const newClusterName = args.new_cluster_name;
        if (!newClusterName) {
            throw new Error("new_cluster_name is required (use --new_cluster_name=my-restored-db)");
        }
        const point = this.restorePoint(args.backup_created_at, args.restore_time);
        const forkRequest: any = {
            name: newClusterName,
            engine: this.state.engine,
            version: this.state.version,
            region: args.region || this.state.region,
            size: args.size || this.state.size,
            num_nodes: args.num_nodes ? parseInt(args.num_nodes) : 1,
            backup_restore: { database_name: this.state.name, backup_created_at: point.at },
        };
        this.printFork(forkRequest, point);
        let response: any;
        try {
            response = request("POST", "/v2/databases", forkRequest);
        } catch (error) {
            throw new Error(`Failed to restore database: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
        if (!response.database) {
            throw new Error("Failed to restore database: DigitalOcean answered without a database object");
        }
        this.printForked(response.database);
    }

    /**
     * The point a restore forks from: restore_time (point-in-time, which
     * only pg and mysql support, and which takes precedence) or
     * backup_created_at. Fails when the engine needs one that isn't given.
     */
    private restorePoint(backupCreatedAt: string | undefined, restoreTime: string | undefined): { at: string; pitr: boolean } {
        const supportsPitr = this.state.engine === "pg" || this.state.engine === "mysql";
        if (restoreTime && supportsPitr) return { at: restoreTime, pitr: true };
        if (backupCreatedAt) return { at: backupCreatedAt, pitr: false };
        if (supportsPitr) {
            throw new Error("Either backup_created_at or restore_time is required. Use --backup_created_at=<timestamp> for backup restore or --restore_time=<timestamp> for point-in-time recovery.");
        }
        if (restoreTime) {
            throw new Error(`backup_created_at is required for ${this.state.engine} (only PostgreSQL and MySQL support point-in-time recovery)`);
        }
        throw new Error(`backup_created_at is required for ${this.state.engine}. Use --backup_created_at=<timestamp> from list-backups.`);
    }

    /** Says what a restore is about to fork. */
    private printFork(forkRequest: any, point: { at: string; pitr: boolean }): void {
        cli.output(`Initiating database restore (fork)`);
        cli.output(`   Source Cluster: ${this.state.name}`);
        cli.output(`   New Cluster Name: ${forkRequest.name}`);
        cli.output(`   Engine: ${this.state.engine} v${this.state.version}`);
        cli.output(`   Region: ${forkRequest.region}`);
        cli.output(`   Size: ${forkRequest.size}`);
        cli.output(`   Nodes: ${forkRequest.num_nodes}`);
        cli.output(`   Restore Point${point.pitr ? " (PITR)" : ""}: ${point.at}`);
    }

    /** Says what a restore forked, and how to follow it. */
    private printForked(db: any): void {
        cli.output(`\nDatabase fork initiated successfully!`);
        cli.output(`   New Cluster ID: ${db.id}`);
        cli.output(`   Status: ${db.status}`);
        cli.output(`\nThe fork operation may take several minutes.`);
        cli.output(`   Use 'get-restore-status --cluster_id=${db.id}' to check progress.`);
        cli.output(`\nImportant: The new cluster is independent and not managed by this entity.`);
        cli.output(`   To manage it with Monk, create a new entity definition.`);
    }

    /**
     * Check the status of a restore (fork) operation.
     * @param cluster_id - The ID of the new forked cluster
     */
    @action("get-restore-status")
    getRestoreStatus(args: Args): void {
        const clusterId = args.cluster_id;
        if (!clusterId) {
            throw new Error("cluster_id is required (use --cluster_id=<new-cluster-id>)");
        }

        try {
            const response = request("GET", `/v2/databases/${clusterId}`);
            
            if (response.database) {
                const db = response.database;
                cli.output(`Restore Status for cluster: ${db.name}`);
                cli.output(`   Cluster ID: ${db.id}`);
                cli.output(`   Status: ${db.status}`);
                cli.output(`   Engine: ${db.engine} v${db.version}`);
                cli.output(`   Region: ${db.region}`);
                cli.output(`   Size: ${db.size}`);
                cli.output(`   Nodes: ${db.num_nodes}`);
                cli.output(`   Created: ${db.created_at}`);
                
                if (db.status === "online") {
                    cli.output(`\nRestore completed! Cluster is online and ready.`);
                    if (db.connection) {
                        cli.output(`\nConnection Details:`);
                        cli.output(`   Host: ${db.connection.host}`);
                        cli.output(`   Port: ${db.connection.port}`);
                        cli.output(`   User: ${db.connection.user}`);
                    }
                } else if (db.status === "forking") {
                    cli.output(`\nRestore in progress... This may take several minutes.`);
                } else if (db.status === "creating") {
                    cli.output(`\nCluster is being created...`);
                } else {
                    cli.output(`\nCurrent status: ${db.status}`);
                }
            } else {
                throw new Error("Database cluster not found");
            }
        } catch (error) {
            throw new Error(`Failed to get restore status: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    /**
     * The cluster with this entity's name, if there is one. A failed lookup
     * throws: taking it for "none" could make a create claim someone's cluster.
     */
    private findExistingDatabase(): any | null {
        return listAll("/v2/databases", "databases").find((db: any) => db.name === this.definition.name) ?? null;
    }

    /** Whether the password goes to secrets instead of state. */
    private usesSecrets(): boolean {
        return !!(this.definition.password_secret_ref || this.definition.uri_secret_ref);
    }

    /**
     * Writes the password and URI to their secrets, and takes them out of
     * state. DigitalOcean sends the password only to some calls, so a call
     * without it leaves the secrets as they are. State names a secret only
     * once it has been written.
     */
    private keepInSecrets(connection: any): void {
        // Without the database:view_credentials scope DigitalOcean sends no
        // password; then the one an older version kept in state is used.
        const password = connection.password || this.state.connection_password;
        const uri = connection.password ? connection.uri : this.state.connection_uri;
        const kept = (value: string | undefined, now: string | undefined, old: string | undefined): string | undefined => {
            if (value && now) {
                secret.set(now, value);
                if (old && old !== now) removeSecret(old);
                return now;
            }
            // Nothing written: a secret no longer asked for is removed only
            // when the password is now in another secret; else it stays named.
            if (old && !now && (password || uri)) {
                removeSecret(old);
                return undefined;
            }
            return old;
        };
        this.state.password_secret = kept(password, this.definition.password_secret_ref, this.state.password_secret);
        this.state.uri_secret = kept(uri, this.definition.uri_secret_ref, this.state.uri_secret);
        if (this.state.password_secret || this.state.uri_secret) {
            this.state.connection_password = undefined;
            this.state.connection_uri = undefined;
        }
    }

    /** Updates state from DigitalOcean's database object. */
    private updateStateFromDatabase(database: any): void {
        this.state.id = database.id;
        this.state.name = database.name;
        this.state.engine = database.engine;
        this.state.version = database.version;
        this.state.status = database.status;
        this.state.num_nodes = database.num_nodes;
        this.state.region = database.region;
        this.state.size = database.size;
        this.state.created_at = database.created_at;
        this.state.tags = database.tags;
        this.state.semantic_version = database.semantic_version;
        if (database.storage_size_mib != null) {
            this.state.storage_size_mib = database.storage_size_mib;
        }

        // Public connection — may be null while cluster is still creating
        if (database.connection) {
            if (this.usesSecrets()) {
                this.keepInSecrets(database.connection);
            } else {
                // Deprecated: the password in state. Set password_secret_ref.
                if (!this.state.connection_uri) {
                    this.state.connection_uri = database.connection.uri;
                }
                if (!this.state.connection_password) {
                    this.state.connection_password = database.connection.password;
                }
            }
            this.state.connection_host = database.connection.host;
            this.state.connection_port = database.connection.port;
            this.state.connection_user = database.connection.user;
            this.state.connection_database = database.connection.database;
            this.state.connection_ssl = database.connection.ssl;
        }

        // Private connection
        if (database.private_connection) {
            // The private URI carries the password too.
            this.state.private_connection_uri = this.usesSecrets()
                ? withoutPassword(database.private_connection.uri)
                : database.private_connection.uri;
            this.state.private_connection_host = database.private_connection.host;
            this.state.private_connection_port = database.private_connection.port;
        } else {
            this.state.private_connection_uri = undefined;
            this.state.private_connection_host = undefined;
            this.state.private_connection_port = undefined;
        }

        // Standby connection (multi-node clusters)
        if (database.standby_connection) {
            this.state.standby_connection_host = database.standby_connection.host;
            this.state.standby_connection_port = database.standby_connection.port;
        } else {
            this.state.standby_connection_host = undefined;
            this.state.standby_connection_port = undefined;
        }
    }

    // ==================== COST ESTIMATION ACTIONS ====================

    /**
     * DigitalOcean Database pricing by size slug (monthly USD)
     * Prices are fixed per size and engine type
     * Source: https://www.digitalocean.com/pricing/managed-databases
     */
    // DigitalOcean does not expose database pricing via API (only droplet pricing).
    // This table is based on https://www.digitalocean.com/pricing/managed-databases
    private static readonly DATABASE_PRICING: Record<string, { price_monthly: number; disk: number }> = {
        'db-s-1vcpu-1gb':   { price_monthly: 15,   disk: 10 },
        'db-s-1vcpu-2gb':   { price_monthly: 25,   disk: 25 },
        'db-s-2vcpu-4gb':   { price_monthly: 50,   disk: 38 },
        'db-s-4vcpu-8gb':   { price_monthly: 100,  disk: 115 },
        'db-s-6vcpu-16gb':  { price_monthly: 200,  disk: 270 },
        'db-s-8vcpu-32gb':  { price_monthly: 395,  disk: 580 },
        'db-s-16vcpu-64gb': { price_monthly: 790,  disk: 1120 },
        'gd-2vcpu-8gb':     { price_monthly: 65,   disk: 25 },
        'gd-4vcpu-16gb':    { price_monthly: 130,  disk: 60 },
        'gd-8vcpu-32gb':    { price_monthly: 260,  disk: 145 },
        'gd-16vcpu-64gb':   { price_monthly: 520,  disk: 325 },
        'gd-32vcpu-128gb':  { price_monthly: 1040, disk: 695 },
        'gd-40vcpu-160gb':  { price_monthly: 1300, disk: 875 },
        'so1_5-2vcpu-16gb':  { price_monthly: 130,  disk: 390 },
        'so1_5-4vcpu-32gb':  { price_monthly: 260,  disk: 790 },
        'so1_5-8vcpu-64gb':  { price_monthly: 520,  disk: 1580 },
        'so1_5-16vcpu-128gb': { price_monthly: 1040, disk: 3160 },
        'so1_5-24vcpu-192gb': { price_monthly: 1560, disk: 4740 },
        'so1_5-32vcpu-256gb': { price_monthly: 2080, disk: 6320 },
    };

    private getDatabasePricing(): {
        basePrice: number;
        pricePerNode: number;
        storageIncludedGb: number;
        source: string;
    } | null {
        const size = this.state.size || this.definition.size;

        const sizeInfo = Database.DATABASE_PRICING[size as string];
        if (!sizeInfo) {
            cli.output(`Warning: Unknown database size: ${size}; pricing not available`);
            return null;
        }

        return {
            basePrice: sizeInfo.price_monthly,
            pricePerNode: sizeInfo.price_monthly,
            storageIncludedGb: sizeInfo.disk,
            source: 'DigitalOcean published pricing (hardcoded)'
        };
    }

    /**
     * Get detailed cost estimate for the database cluster
     */
    @action("get-cost-estimate")
    getCostEstimate(): void {
        cli.output(`\nCost Estimate for DigitalOcean Database: ${this.state.name || this.definition.name}`);
        cli.output(`${'='.repeat(60)}`);
        if (this.state.existing) {
            cli.output(`The cluster is adopted (someone else's, adopt: true): it costs this entity nothing`);
            cli.output(`ESTIMATED MONTHLY COST: $0.00`);
            return;
        }
        const c = this.costClusterInfo();
        this.printClusterConfig(c);
        const pricing = this.getDatabasePricing();
        if (!pricing) {
            cli.output(`\nError: Could not determine pricing for size: ${c.size}`);
            return;
        }
        cli.output(`\nPricing Information:`);
        cli.output(`   Source: ${pricing.source}`);
        cli.output(`   Base Price per Node: $${pricing.basePrice.toFixed(2)}/month`);
        cli.output(`   Storage Included: ${pricing.storageIncludedGb} GB per node`);
        // Storage is in the base price; additional storage and transfer are
        // usage-based, and not in the total.
        const computeCost = pricing.pricePerNode * c.numNodes;
        this.printCostBreakdown(c, pricing, computeCost);
        cli.output(`\n${'='.repeat(60)}`);
        cli.output(`ESTIMATED MONTHLY COST: $${computeCost.toFixed(2)}`);
        cli.output(`${'='.repeat(60)}`);
        this.printCostNotes();
    }

    /** The cluster's size, engine, nodes, region and version: DigitalOcean's, else state's, else the definition's. */
    private costClusterInfo(): { size: string; engine: string; numNodes: number; region: string; version?: string } {
        let dbInfo: any = null;
        if (this.state.id) {
            try {
                dbInfo = request("GET", `/v2/databases/${this.state.id}`).database;
            } catch (error) {
                cli.output(`Warning: Could not fetch current database info: ${(error as Error).message}`);
            }
        }
        return {
            size: dbInfo?.size || this.state.size || this.definition.size,
            engine: dbInfo?.engine || this.state.engine || this.definition.engine,
            numNodes: dbInfo?.num_nodes || this.state.num_nodes || this.definition.num_nodes,
            region: dbInfo?.region || this.state.region || this.definition.region,
            version: dbInfo?.version || this.state.version || this.definition.version,
        };
    }

    private printClusterConfig(c: { size: string; engine: string; numNodes: number; region: string; version?: string }): void {
        cli.output(`\nCluster Configuration:`);
        cli.output(`   Name: ${this.state.name || this.definition.name}`);
        cli.output(`   Engine: ${c.engine} ${c.version ? `v${c.version}` : ''}`);
        cli.output(`   Size: ${c.size}`);
        cli.output(`   Nodes: ${c.numNodes}`);
        cli.output(`   Region: ${c.region}`);
        cli.output(`   Status: ${this.state.status || 'unknown'}`);
    }

    private printCostBreakdown(c: { engine: string; numNodes: number }, pricing: { pricePerNode: number; storageIncludedGb: number }, computeCost: number): void {
        const n = c.numNodes;
        cli.output(`\nCost Breakdown:`);
        cli.output(`   Compute (${n} node${n > 1 ? 's' : ''} x $${pricing.pricePerNode.toFixed(2)}): $${computeCost.toFixed(2)}/month`);
        cli.output(`   Storage Included: ${pricing.storageIncludedGb * n} GB`);
        // $0.10/GB/month is DigitalOcean's published rate, not from an API.
        cli.output(`   Additional Storage: $0.10/GB/month (if needed, not included in total)`);
        if (n > 1) {
            cli.output(`\nHigh Availability:`);
            cli.output(`   Standby Nodes: ${n - 1}`);
            cli.output(`   Automatic Failover: Enabled`);
        }
        cli.output(`\nBackups:`);
        cli.output(`   Daily Backups: Included`);
        cli.output(`   Retention: 7 days`);
        cli.output(`   Point-in-Time Recovery: ${c.engine === 'pg' || c.engine === 'mysql' ? 'Supported' : 'Not supported'}`);
    }

    private printCostNotes(): void {
        cli.output(`\nNotes:`);
        cli.output(`   - Prices are estimates based on DigitalOcean's published pricing`);
        cli.output(`   - DigitalOcean database pricing is uniform across regions`);
        cli.output(`   - Additional storage and network transfer are usage-based and NOT included in the total`);
        // $0.01/GB is DigitalOcean's published rate, not from an API.
        cli.output(`   - Network transfer: First 1TB outbound free, then $0.01/GB (published rate, not API-sourced)`);
    }

    /**
     * Returns cost information in the format expected by Monk billing system.
     * This lifecycle method is called automatically by the core to collect entity costs.
     * 
     * Returns JSON in format:
     * {
     *   "type": "digitalocean-database",
     *   "costs": {
     *     "month": {
     *       "amount": "X.XX",
     *       "currency": "USD"
     *     }
     *   }
     * }
     */
    @action("costs")
    costs(): void {
        if (this.state.existing) {
            // Adopted: someone else's cluster, billed to them.
            cli.output(JSON.stringify({ type: "digitalocean-database", costs: { month: { amount: "0.00", currency: "USD" } } }));
            return;
        }
        // Get current database info
        let dbInfo: any = null;
        if (this.state.id) {
            try {
                const response = request("GET", `/v2/databases/${this.state.id}`);
                dbInfo = response.database;
            } catch (error) {
                cli.output(JSON.stringify({
                    type: "digitalocean-database",
                    costs: {
                        month: {
                            amount: "0",
                            currency: "USD",
                            error: `Could not retrieve database info: ${(error as Error).message}`
                        }
                    }
                }));
                return;
            }
        }

        const numNodes = dbInfo?.num_nodes || this.state.num_nodes || this.definition.num_nodes;

        // Get pricing
        const pricing = this.getDatabasePricing();
        if (!pricing) {
            cli.output(JSON.stringify({
                type: "digitalocean-database",
                costs: {
                    month: {
                        amount: "0",
                        currency: "USD",
                        error: "Could not determine pricing for database size"
                    }
                }
            }));
            return;
        }

        // Calculate total monthly cost
        const totalCost = pricing.pricePerNode * numNodes;

        const result = {
            type: "digitalocean-database",
            costs: {
                month: {
                    amount: totalCost.toFixed(2),
                    currency: "USD"
                }
            }
        };

        cli.output(JSON.stringify(result));
    }
}