import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, getOrNone, listPages, findPending, clearPending, FindCreated } from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, ownedOnce, requireId } from "./common.ts";

export interface ToolbeltDefinition {
    /** @description Toolbelt name, unique among the team's active toolbelts: a-z, 0-9, _ and -, starting with a letter, at most 64 (search is reserved) */
    name: string;
    /** @description Human-readable label (at most 128 bytes); set at create, can't change */
    display_name?: string;
    /** @description Description (at most 255 bytes); set at create, can't change */
    toolbelt_description?: string;
    /** @description Catalog tool slugs (<provider>_<name>), each optionally pinned as <slug>@<version>; the toolbelt holds exactly these */
    tools?: string[];
    /** @description Use a toolbelt of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a toolbelt is refused */
    adopt?: boolean;
}

// ownership: state-only. A toolbelt carries no tags; its description could
// hold a marker, but it is the definition's toolbelt_description, set once
// at create and never changeable, so a toolbelt with the definition's name
// found before the create is someone else's (refused unless adopt: true),
// and only one this entity's state records, or one a create whose answer
// was lost made since it was sent, is its own.

export interface ToolbeltState {
    /** @description Toolbelt name */
    name?: string;
    /** @description Current version, e.g. "3" */
    version?: string;
    /** @description How sessions reference this version: toolbelt:<name>@<version> */
    reference?: string;
    /** @description Members of the current version, each <tool_slug>@<version> */
    tools?: string[];
    /** @description When a create whose answer was lost was sent (ms), until the toolbelt is found */
    create_sent?: number;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/action-gateway/toolbelts";
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** A version as members and pins name it ("3"), whether the API says "3" or "v3". */
function plainVersion(v: unknown): string {
    return String(v ?? "").replace(/^v/i, "");
}

/** A tool entry split into its slug and pinned version, if any. */
function parse(entry: string): { slug: string; version?: string } {
    const at = entry.lastIndexOf("@");
    return at > 0 ? { slug: entry.slice(0, at), version: entry.slice(at + 1) } : { slug: entry };
}

/**
 * An Action Gateway toolbelt: a versioned, team-owned set of tools that
 * sessions attach as `toolbelt:<name>@<version>`.
 *
 * Changing `tools` adds and removes members, and each change makes a new
 * version; `state.reference` names the current one. New members are added
 * before any is removed; a member pinned to another version is removed and
 * added again with the new pin, which must be the tool's current released
 * version (checked first, so a refused pin changes nothing). The display name and
 * description are kept by every version and can't be changed. A toolbelt
 * with the same name that someone else made is refused unless the
 * definition sets adopt: true; then it is used, never changed, and left in
 * place on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.reference` - `toolbelt:<name>@<version>`, for a session's tools
 */
export class Toolbelt extends MonkEntity<ToolbeltDefinition, ToolbeltState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    private tbPath(): string {
        return `${BASE}/${this.definition.name}`;
    }

    private wanted(): Array<{ slug: string; version?: string }> {
        const seen = new Map<string, { slug: string; version?: string }>();
        for (const t of this.definition.tools || []) {
            if (!t) continue;
            const p = parse(t);
            const before = seen.get(p.slug);
            if (before && before.version && p.version && before.version !== p.version) {
                throw new Error(`Tool ${p.slug} is pinned to two versions`);
            }
            seen.set(p.slug, { slug: p.slug, version: p.version ?? before?.version });
        }
        return [...seen.values()];
    }

    /** How a create is found: by name, made since it was sent (each version has its own created_at; right after a lost create the latest is the first). */
    private lookup(): FindCreated<any> {
        return byName(() => getOrNone(this.tbPath(), "toolbelt"), (tb: any) => tb.created_at);
    }

    private record(tb: any): void {
        this.state.name = tb.name;
        this.state.version = tb.version;
        this.state.reference = tb.reference ? `toolbelt:${tb.reference}` : `toolbelt:${tb.name}@${tb.version}`;
        this.state.tools = Array.isArray(tb.tools) ? [...tb.tools] : [];
    }

    override create(): void {
        const d = this.definition;
        if (!NAME.test(d.name || "") || d.name === "search") {
            throw new Error(`Name ${d.name} is invalid: a-z, 0-9, _ and -, starting with a letter, at most 64, and not search`);
        }
        const body: any = { name: d.name, tools: this.wanted().map((t) => (t.version ? `${t.slug}@${t.version}` : t.slug)) };
        if (d.display_name != null) body.display_name = d.display_name;
        if (d.toolbelt_description != null) body.description = d.toolbelt_description;
        const made = ownedOnce(this.state, {
            what: `toolbelt ${d.name}`,
            ...this.lookup(),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.name && !this.state.existing,
            post: () => field(request("POST", BASE, body), "toolbelt", "POST", BASE),
        });
        if (made.pending) return;
        const adopted = made.adopted;
        this.record(made.resource);
        this.state.existing = adopted ? true : undefined;
        cli.output(adopted
            ? `Toolbelt ${d.name} existed already; it is used as it is (adopt: true), and left in place on delete`
            : `Created toolbelt ${this.state.reference}`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `toolbelt ${this.state.name}`, "update")) return;
        if (this.state.create_sent != null && !this.state.name) {
            this.create();
            if (this.state.create_sent != null || !this.state.name) return;
        }
        if (!this.state.name) {
            this.create();
            return;
        }
        const d = this.definition;
        if (d.name !== this.state.name) {
            throw new Error(`A toolbelt's name can't change (it is ${this.state.name}); delete it and create it again`);
        }
        const current = getOrNone(this.tbPath(), "toolbelt");
        if (!current) {
            cli.output(`Toolbelt ${d.name} is gone (deleted outside Monk); creating it again`);
            this.clear();
            this.create();
            return;
        }
        this.record(current);
        if (d.display_name != null && (current.display_name || "") !== d.display_name) {
            throw new Error(`A toolbelt's display_name can't change (it is "${current.display_name || ""}"); delete it and create it again`);
        }
        if (d.toolbelt_description != null && (current.description || "") !== d.toolbelt_description) {
            throw new Error("A toolbelt's description can't change; delete it and create it again");
        }
        const have = new Map<string, string>();
        for (const m of current.tools || []) {
            const p = parse(m);
            have.set(p.slug, p.version || "");
        }
        const want = this.wanted();
        const wantSlugs = new Set(want.map((t) => t.slug));
        const entry = (t: { slug: string; version?: string }) => (t.version ? `${t.slug}@${t.version}` : t.slug);
        const added = want.filter((t) => !have.has(t.slug));
        const repinned = want.filter((t) => have.has(t.slug) && t.version && plainVersion(t.version) !== plainVersion(have.get(t.slug)));
        const removed = [...have.keys()].filter((s) => !wantSlugs.has(s));
        if (added.length === 0 && repinned.length === 0 && removed.length === 0) {
            cli.output(`Toolbelt ${this.state.reference} is up to date`);
            return;
        }
        // A pin the API would refuse is refused before anything changes.
        for (const t of [...added, ...repinned]) if (t.version) this.checkPin(t.slug, t.version, have.get(t.slug));
        // New members first, so a failure loses none; then the repinned ones,
        // which the API takes only once the old pin is out; then the ones
        // dropped.
        if (added.length > 0) this.change("add", added.map(entry));
        if (repinned.length > 0) {
            this.change("remove", repinned.map((t) => t.slug));
            try {
                this.change("add", repinned.map(entry));
            } catch (e) {
                this.restore(repinned.map((t) => `${t.slug}@${have.get(t.slug)}`));
                throw e;
            }
        }
        if (removed.length > 0) this.change("remove", removed);
        cli.output(`Toolbelt is now ${this.state.reference}`);
    }

    /** Adds (op add) or removes (op remove) members, recording the version that makes. */
    private change(op: "add" | "remove", tools: string[]): void {
        const path = `${this.tbPath()}/tools/${op}`;
        this.record(field(request("POST", path, { tools }), "toolbelt", "POST", path));
    }

    /** Adds back members whose new pin failed, at the pins they had (or, if that is refused, unpinned). */
    private restore(tools: string[]): void {
        try {
            this.change("add", tools);
        } catch (_e) {
            try {
                this.change("add", tools.map((t) => parse(t).slug));
            } catch (e2) {
                cli.output(`Adding back ${tools.join(", ")} failed (${(e2 as Error).message.split("\n")[0]}); the next update adds them`);
            }
        }
    }

    /**
     * Fails unless version is the tool's current released version, the only
     * pin the API adds. Tools the version list doesn't know (an MCP
     * server's) are left for the API to check.
     */
    private checkPin(slug: string, version: string, held: string | undefined): void {
        let versions: any[];
        try {
            versions = listPages(`/v2/action-gateway/tools/${encodeURIComponent(slug)}/versions`, "versions");
        } catch (e) {
            if (httpFailure(e)?.status === 404) return;
            throw e;
        }
        const latest = versions.find((v: any) => v.latest) || versions[0];
        if (!latest || plainVersion(latest.version) === plainVersion(version)) return;
        throw new Error(`Tool ${slug} can't be pinned to version ${version}: a toolbelt can only add a tool's current released version ` +
            `(${plainVersion(latest.version)})${held ? `; the toolbelt keeps ${slug}@${held}` : ""}`);
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.name = undefined;
        this.state.version = undefined;
        this.state.reference = undefined;
        this.state.tools = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `toolbelt ${this.state.name}`, "delete")) {
            this.clear();
            return;
        }
        if (!this.state.name) {
            // A create whose answer was lost, looked for a while (a name is
            // unique among active toolbelts: there is at most one).
            const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })[0];
            if (lost) this.record(lost);
        }
        if (!this.state.name) {
            cli.output("No toolbelt to delete");
        } else {
            const gone = !deleteIfExists(() => request("DELETE", `${BASE}/${this.state.name}`));
            cli.output(gone ? `Toolbelt ${this.state.name} not found (already deleted)` : `Deleted toolbelt ${this.state.name}`);
        }
        this.clear();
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
                cli.output(`Toolbelt ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.name) return false;
        const tb = getOrNone(`${BASE}/${this.state.name}`, "toolbelt");
        if (!tb) {
            cli.output(`Toolbelt ${this.state.name} is gone`);
            return false;
        }
        this.record(tb);
        return true;
    }

    /** Prints the current version (or --version=<n>) with its members. */
    @action()
    get(args?: Args): void {
        const name = requireId(this.state.name, "toolbelt");
        const q = args?.version ? `?version=${encodeURIComponent(args.version)}` : "";
        const path = `${BASE}/${name}${q}`;
        cli.output(JSON.stringify(field(request("GET", path), "toolbelt", "GET", path), null, 2));
    }
}
