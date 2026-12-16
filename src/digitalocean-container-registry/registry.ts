import cli from "cli";
import secret from "secret";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, ensureOwned, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, madeSince, CreateOnce, Created, FindCreated, PendingCreate } from "monkec/digitalocean";

// ownership: state-only, a DigitalOcean container registry has no tags,
// labels or description to carry an owner marker; a registry found before
// the create is someone else's (a create whose answer was lost is told by
// its created_at).

export interface RegistryDefinition {
    /** @description Registry name, unique across DigitalOcean: lowercase letters, digits and -, up to 63 */
    name: string;
    /** @description Region where the registry's data is stored: nyc3, sfo3, sfo2, ams3, sgp1, fra1, blr1 or syd1 */
    region: string;
    /**
     * @description Subscription tier: starter, basic or professional. The tier
     * is the account's, shared by all its registries; it is set when the
     * account has none, and otherwise only compared
     */
    subscription_tier?: string;
    /** @description Ignored: DigitalOcean no longer takes a storage quota */
    storage_quota_bytes?: number;
    /**
     * @description Use a registry someone else made, as it is: it is left in
     * place on delete, and costs nothing. Without it, a registry with this
     * name in the account that this entity didn't make is refused
     */
    adopt?: boolean;
}

export interface RegistryState extends PendingCreate {
    /** @description Registry name */
    name?: string;
    /** @description Region */
    region?: string;
    /** @description The account's subscription tier */
    subscription_tier?: string;
    /** @description Storage used, in bytes */
    storage_usage_bytes?: number;
    /** @description Where images go: registry.digitalocean.com/<name> */
    server_url?: string;
    /** @description When it was made */
    created_at?: string;
    /**
     * @description Whether it is someone else's, adopted (adopt: true), or
     * recorded so by an older version (which set it on every update); then
     * it is left in place on delete
     */
    existing?: boolean;
    /** @description When a create whose answer was lost was sent (ms), until the registry is found */
    create_sent?: number;
    /** @description Unused here: a registry is created as defined (part of the shared lost-create state) */
    pending_digest?: string;
    /**
     * @description No longer used: older versions kept the credentials' user
     * part here, which is a token. Cleared whenever the registry is read; kept
     * so state written by older versions still loads
     */
    username?: string;
    /** @description No longer used (DigitalOcean dropped storage quotas); cleared whenever the registry is read; kept so older state loads */
    storage_quota_bytes?: number;
}

const REGISTRIES = "/v2/registries";

/**
 * createOnce under the adoption rule (ensureOwned): a registry found before
 * any create is sent is someone else's, refused unless rule.adopt (or
 * rule.ownedBefore); a create whose answer was lost is the entity's own,
 * found by createOnce (also across steps, while state.create_sent is set).
 */
function createOwned<T>(
    state: PendingCreate,
    spec: CreateOnce<T>,
    rule: { owner: string; adopt?: boolean; ownedBefore?: boolean },
): { made: Created<T>; existing: boolean } {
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

/** DigitalOcean's garbage collection types, by the names this entity took before. */
const GC_TYPES: Record<string, string> = {
    untagged_manifests_only: "untagged manifests only",
    unreferenced_blobs_only: "unreferenced blobs only",
    unreferenced_blobs_and_manifests: "untagged manifests and unreferenced blobs",
    untagged_manifests_and_unreferenced_blobs: "untagged manifests and unreferenced blobs",
};

/** Monthly prices from https://www.digitalocean.com/pricing/container-registry (no pricing API). */
const PRICES: Record<string, { month: number; storage: string }> = {
    starter: { month: 0, storage: "500 MiB" },
    basic: { month: 5, storage: "5 GiB" },
    professional: { month: 20, storage: "100 GiB" },
};

/**
 * @description DigitalOcean Container Registry entity.
 * A private container registry (`/v2/registries`); an account can have
 * several, sharing one subscription tier.
 *
 * A registry with the same name that this entity didn't make is refused,
 * unless the definition sets `adopt: true`: then it is used as it is, left
 * in place on delete, and costs nothing. A registry can't carry an owner
 * marker, so only state tells this entity's registry from someone else's.
 * State from an older version that recorded `existing` (it set it on every
 * update, made or found) counts as adopted.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: Docker credentials, only through the `docker-credentials` action
 *
 * ## State Fields for Composition
 * - `state.name` - Registry name
 * - `state.server_url` - registry.digitalocean.com/<name>, the prefix of image names
 */
export class Registry extends MonkEntity<RegistryDefinition, RegistryState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    private registryPath(): string {
        return `${REGISTRIES}/${encodeURIComponent(this.definition.name)}`;
    }

    /** The registry, or nothing if DigitalOcean has none by that name. */
    private find(): any {
        try {
            return field(request("GET", this.registryPath()), "registry", "GET", this.registryPath());
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    /**
     * How createOnce and findPending find the registry a create made: by its
     * name (unique across DigitalOcean), made since the create was sent.
     */
    private lookup(): FindCreated<any> {
        return { find: () => this.find(), owned: (r, sentAt) => madeSince(r.created_at, sentAt) };
    }

    /** The account's subscription tier slug, if it has one. */
    private accountTier(): string | undefined {
        try {
            return request("GET", `${REGISTRIES}/subscription`)?.subscription?.tier?.slug;
        } catch (e) {
            if (httpFailure(e)?.status === 404) return undefined;
            throw e;
        }
    }

    private remember(r: any): void {
        this.state.name = r.name;
        this.state.region = r.region;
        this.state.storage_usage_bytes = r.storage_usage_bytes;
        this.state.created_at = r.created_at;
        this.state.server_url = `registry.digitalocean.com/${r.name}`;
        // Older versions kept the credentials' user part, which is a token.
        this.state.username = undefined;
        this.state.storage_quota_bytes = undefined;
    }

    /** Compares the account's tier with the definition's, and says if they differ. */
    private checkTier(tier: string | undefined): void {
        this.state.subscription_tier = tier;
        const want = this.definition.subscription_tier;
        if (want && tier && want !== tier) {
            cli.output(`The account's registry tier is ${tier}, not ${want}; the tier is shared by all its registries, so it is left as it is`);
        }
    }

    override create(): void {
        const d = this.definition;
        const tier = this.accountTier();
        const body: any = { name: d.name, region: d.region };
        // DigitalOcean wants a tier slug with every create, though its
        // reference says only name is required: with a subscription, the
        // account's (its tier isn't changed); without one, the definition's.
        const slug = tier ?? d.subscription_tier;
        if (slug) body.subscription_tier_slug = slug;
        const { made, existing } = createOwned(this.state, {
            what: `registry ${d.name}`,
            ...this.lookup(),
            post: () => {
                // Only a registry that must be made needs a tier: one found
                // by name is used without it.
                if (!slug) {
                    throw new Error(`the account has no registry subscription yet: set subscription_tier ` +
                        `(starter, basic or professional) to make registry ${d.name}`);
                }
                try {
                    return field(request("POST", REGISTRIES, body), "registry", "POST", REGISTRIES);
                } catch (e) {
                    if (httpFailure(e)?.status === 409) {
                        throw new Error(`registry name ${d.name} is taken (names are unique across DigitalOcean); choose another`);
                    }
                    if (httpFailure(e)?.status === 422 && /already has a registry/i.test(String((e as Error).message))) {
                        throw new Error(`the account's registry tier (${slug}) allows no more registries: ` +
                            `set name to one the account has, or raise the tier (it is the account's, so this entity doesn't change it)`);
                    }
                    throw e;
                }
            },
        }, {
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.name && !this.state.existing,
        });
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (made.pending) return;
        const resource = made.resource;
        this.remember(resource);
        this.state.existing = existing || undefined;
        this.checkTier(tier ?? d.subscription_tier);
        cli.output(existing
            ? `Registry ${d.name} is adopted; it will be left in place on delete`
            : `Created registry ${d.name} in ${resource.region}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `registry ${this.state.name}`, "update")) return;
        // Nothing made yet (or a create whose answer was lost): a registry
        // found by name now is someone else's unless create finds it its own.
        if (!this.state.name) {
            this.create();
            return;
        }
        if (this.state.name !== this.definition.name) {
            throw new Error(`a registry can't be renamed (it is ${this.state.name}); delete it and make ${this.definition.name}`);
        }
        const r = this.find();
        if (!r) {
            cli.output(`Registry ${this.state.name} is gone (deleted outside Monk); creating it again`);
            this.state.existing = undefined;
            this.state.name = undefined;
            this.create();
            return;
        }
        if (r.region && r.region !== this.definition.region) {
            throw new Error(`registry ${r.name} is in ${r.region}; its region can't change`);
        }
        this.remember(r);
        this.checkTier(this.accountTier());
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `registry ${this.state.name}`, "delete")) {
            this.forget();
            return;
        }
        // The registry a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        clearPending(this.state);
        if (!this.state.name && lost.length > 0) {
            this.remember(lost[0]);
            this.state.existing = undefined;
        }
        if (!this.state.name) {
            cli.output("No registry to delete");
            this.state.existing = undefined;
            return;
        }
        const gone = !deleteIfExists(() => request("DELETE", `${REGISTRIES}/${encodeURIComponent(this.state.name!)}`));
        cli.output(gone ? `Registry ${this.state.name} not found (already deleted)` : `Deleted registry ${this.state.name}`);
        this.forget();
    }

    private forget(): void {
        this.state.name = undefined;
        this.state.server_url = undefined;
        this.state.region = undefined;
        this.state.storage_usage_bytes = undefined;
        this.state.created_at = undefined;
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
                cli.output(`Registry ${this.definition.name} isn't there yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
            this.checkTier(this.accountTier() ?? this.definition.subscription_tier);
        }
        if (!this.state.name) return false;
        this.current();
        return true;
    }

    checkLiveness(): boolean { return this.checkReadiness(); }

    private need(): string {
        if (!this.state.name) throw new Error("No registry yet");
        return this.state.name;
    }

    /** The entity's registry as DigitalOcean has it now, remembered in state; throws if it is gone. */
    private current(): any {
        this.need();
        const r = this.find();
        if (!r) throw new Error(`registry ${this.state.name} not found`);
        this.remember(r);
        return r;
    }

    /** Prints the registry: region, the account's tier, storage used and where images go. */
    @action()
    getRegistry(_args?: Args): void {
        const r = this.current();
        cli.output(`Registry ${r.name} in ${r.region}, tier ${this.accountTier() ?? "none"}, ` +
            `${r.storage_usage_bytes ?? 0} bytes used, made ${r.created_at}; images go to ${this.state.server_url}`);
    }

    /** Lists all of the account's registries. */
    @action()
    listRegistries(_args?: Args): void {
        const all = listAll(REGISTRIES, "registries");
        if (all.length === 0) cli.output("No registries");
        for (const r of all) cli.output(`${r.name}\t${r.region}\t${r.storage_usage_bytes ?? 0} bytes`);
    }

    /** Lists the registry's repositories, with their tag and manifest counts. */
    @action()
    listRepositories(_args?: Args): void {
        const name = encodeURIComponent(this.need());
        const repos = listAll(`${REGISTRIES}/${name}/repositoriesV2`, "repositories");
        if (repos.length === 0) cli.output(`No repositories in ${this.state.name}`);
        for (const r of repos) cli.output(`${r.name}\t${r.tag_count ?? 0} tags\t${r.manifest_count ?? 0} manifests`);
    }

    /** Prints the storage the registry uses, and what the account's tier includes. */
    @action()
    getStorageUsage(_args?: Args): void {
        const r = this.current();
        const mb = Math.round((r.storage_usage_bytes ?? 0) / (1024 * 1024));
        const tier = this.accountTier();
        const included = tier && PRICES[tier] ? `, ${PRICES[tier].storage} included in ${tier}` : "";
        cli.output(`Registry ${r.name}: ${mb} MiB used${included}`);
    }

    /**
     * Starts a garbage collection, of --type untagged_manifests_only (the
     * default), unreferenced_blobs_only or
     * untagged_manifests_and_unreferenced_blobs (or DigitalOcean's names).
     */
    @action()
    runGarbageCollection(args?: Args): void {
        const name = encodeURIComponent(this.need());
        const given = String(args?.type || "untagged_manifests_only");
        const type = GC_TYPES[given] ?? (Object.values(GC_TYPES).includes(given) ? given : undefined);
        if (!type) throw new Error(`Usage: --type=${Object.keys(GC_TYPES).join("|")}`);
        const path = `${REGISTRIES}/${name}/garbage-collection`;
        const gc = field(request("POST", path, { type }), "garbage_collection", "POST", path);
        cli.output(`Garbage collection ${gc.uuid} started (${type})`);
    }

    /**
     * Writes a Docker config.json for the registry to a secret, for pulls
     * (or pushes, with --read_write=true). It is never printed.
     */
    @action()
    dockerCredentials(args?: Args): void {
        const name = encodeURIComponent(this.need());
        const target = args?.secret as string;
        if (!target) throw new Error("Usage: monk do <registry>/docker-credentials --secret=<secret> [--read_write=true] [--expiry_seconds=<n>]");
        const q: string[] = [];
        if (String(args?.read_write) === "true") q.push("read_write=true");
        if (args?.expiry_seconds) q.push(`expiry_seconds=${encodeURIComponent(String(args.expiry_seconds))}`);
        const path = `${REGISTRIES}/${name}/docker-credentials${q.length ? `?${q.join("&")}` : ""}`;
        const config = request("GET", path);
        if (!config?.auths) throw new Error(`DigitalOcean GET ${path} answered without "auths"`);
        secret.set(target, JSON.stringify(config));
        cli.output(`Docker credentials for ${this.state.name} written to secret ${target}`);
    }

    /**
     * The tier the account is billed for: the account's, as DigitalOcean
     * says (the definition's is only compared with it); if it can't be
     * read, the last one read, then the definition's.
     */
    private billedTier(): string {
        let tier: string | undefined;
        try {
            tier = this.accountTier();
        } catch (_e) {
            tier = undefined;
        }
        return tier || this.state.subscription_tier || this.definition.subscription_tier || "basic";
    }

    /** Prints the monthly price of the tier, which covers all of the account's registries. */
    @action()
    getCostEstimate(_args?: Args): void {
        if (this.state.existing) {
            cli.output(`Registry ${this.definition.name} was adopted (adopt: true): it is someone else's, and costs this entity nothing`);
            return;
        }
        const tier = this.billedTier();
        const p = PRICES[tier] ?? PRICES.basic;
        cli.output(`Registry ${this.definition.name}: tier ${tier}, $${p.month.toFixed(2)}/month, ${p.storage} storage included.`);
        cli.output("The tier is the account's: one price covers all of its registries.");
    }

    /**
     * The monthly cost as JSON, for Monk's billing. The tier is billed per
     * account, not per registry, so a registry costs nothing of its own;
     * the tier's price is reported as account_base_monthly, for the billing
     * system to count once per account.
     */
    @action()
    costs(_args?: Args): void {
        if (this.state.existing) {
            cli.output(JSON.stringify({
                type: "digitalocean-container-registry",
                costs: { month: { amount: "0.00", currency: "USD", account_base_monthly: "0.00", note: "Adopted registry: not this entity's" } },
            }));
            return;
        }
        const tier = this.billedTier();
        const p = PRICES[tier] ?? PRICES.basic;
        cli.output(JSON.stringify({
            type: "digitalocean-container-registry",
            costs: {
                month: {
                    amount: "0.00",
                    currency: "USD",
                    account_base_monthly: p.month.toFixed(2),
                    note: "The subscription tier is billed per account, shared by all its registries",
                },
            },
        }));
    }
}
