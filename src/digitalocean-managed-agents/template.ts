import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, leaveAdopted } from "monkec/resilience";
import { request, field, getOrNone, listPages, findPending, clearPending, FindCreated } from "monkec/digitalocean";
import { byName, compareOnEveryUpdate, ownedOnce, requireId } from "./common.ts";

/**
 * How many times, and how far apart, a delete looks for running builds to
 * end: ten minutes in all, shared by every template the delete deletes.
 */
const BUILD_WAIT_LOOKS = 60;
const BUILD_WAIT_MS = 10000;

export interface TemplateDefinition {
    /** @description Template name; can't change */
    name: string;
    /** @description Base template: coding-base, coding-claude-code, coding-codex, coding-hermes, coding-opencode or langgraph */
    base_template: string;
    /** @description OCI image the template is built from, rebased onto the base template, e.g. registry.digitalocean.com/my-team/agent-base:1.2 */
    source_oci_ref: string;
    /** @description Use a template of this name that someone else made, as it is: Monk never rebuilds or deletes it. Without it, such a template is refused */
    adopt?: boolean;
}

// ownership: state-only. A template carries no tags or free-text field
// (a name, a base template and an image are all it has), so a template with
// the definition's name found before the create is someone else's (refused
// unless adopt: true), and only one this entity's state records, or one a
// create whose answer was lost made since it was sent, is its own.

export interface TemplateState {
    /** @description Template ID */
    template_id?: string;
    /** @description Name */
    name?: string;
    /** @description TEMPLATE_STATUS_PENDING, _BUILDING, _READY or _FAILED */
    status?: string;
    /** @description Base template last sent */
    base_template?: string;
    /** @description OCI image last sent */
    source_oci_ref?: string;
    /** @description When a create whose answer was lost was sent (ms), until the template is found */
    create_sent?: number;
    /** @description What that create sent (base template and image), recorded when it is found */
    pending_digest?: string;
    /** @description Whether it existed before the entity; then it is not changed, and left in place on delete */
    existing?: boolean;
}

const BASE = "/v2/harness-runtime/templates";
const BASES = ["coding-base", "coding-claude-code", "coding-codex", "coding-hermes", "coding-opencode", "langgraph"];

/**
 * A Harness Runtime custom sandbox template: a team image built from an
 * OCI image rebased onto a base template. Create and update start a build;
 * the readiness check waits until the template is ready, and fails with
 * the build's error if the build fails.
 *
 * A template with the same name that someone else made is refused unless
 * the definition sets adopt: true; then it is used, never changed, and
 * left in place on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.name` - the template, for an environment spec's sandbox template
 */
export class Template extends MonkEntity<TemplateDefinition, TemplateState> {
    protected override isIdempotentUpdateEnabled(): boolean {
        return compareOnEveryUpdate();
    }

    // A build pulls and rebases an image: up to half an hour.
    static readonly readiness = { period: 15, initialDelay: 10, attempts: 120 };

    private check(): void {
        const d = this.definition;
        if (!BASES.includes(d.base_template)) throw new Error(`base_template must be one of ${BASES.join(", ")}, not ${d.base_template}`);
        if (!d.source_oci_ref) throw new Error("source_oci_ref is required");
    }

    private findByName(): any {
        return listPages(BASE, "templates").find((t: any) => t.name === this.definition.name);
    }

    /** How a create is found: by name, made since it was sent. */
    private lookup(): FindCreated<any> {
        return byName(() => this.findByName(), (t: any) => t.created_at);
    }

    /** Records what made the template: the base and image a create or update sent (JSON, as pending_digest keeps them). */
    private recordSent(sent: string | undefined): void {
        let v: any;
        try {
            v = JSON.parse(sent || "null");
        } catch (_e) {
            v = null;
        }
        this.state.base_template = Array.isArray(v) ? v[0] : undefined;
        this.state.source_oci_ref = Array.isArray(v) ? v[1] : undefined;
    }

    private record(t: any): void {
        this.state.template_id = t.template_id;
        this.state.name = t.name;
        this.state.status = t.status;
    }

    override create(): void {
        this.check();
        const d = this.definition;
        const body = { name: d.name, base_template: d.base_template, source_oci_ref: d.source_oci_ref };
        const made = ownedOnce(this.state, {
            what: `template ${d.name}`,
            ...this.lookup(),
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.template_id && !this.state.existing,
            post: () => field(request("POST", BASE, body), "template", "POST", BASE),
            digest: JSON.stringify([d.base_template, d.source_oci_ref]),
        });
        if (made.pending) return;
        this.record(made.resource);
        this.state.existing = made.adopted ? true : undefined;
        if (made.adopted) {
            cli.output(`Template ${d.name} existed already; it is used as it is (adopt: true), and left in place on delete`);
            return;
        }
        // What was sent: an image changed since a lost create was sent is
        // built by the next update.
        this.recordSent(made.digest);
        cli.output(`Created template ${d.name} (${this.state.template_id}); building it`);
    }

    override update(): void {
        if (leaveAdopted(this.state.existing, `template ${this.state.name}`, "update")) return;
        if (this.state.create_sent != null && !this.state.template_id) {
            this.create();
            if (this.state.create_sent != null || !this.state.template_id) return;
        }
        if (!this.state.template_id) {
            this.create();
            return;
        }
        const path = `${BASE}/${this.state.template_id}`;
        const current = getOrNone(path, "template");
        if (!current) {
            cli.output(`Template ${this.state.name} is gone (deleted outside Monk); creating it again`);
            this.clear();
            this.create();
            return;
        }
        this.record(current);
        this.check();
        const d = this.definition;
        if (current.name !== d.name) throw new Error(`A template's name can't change (it is ${current.name}); delete it and create it again`);
        const same = d.base_template === this.state.base_template && d.source_oci_ref === this.state.source_oci_ref;
        // A failed build (a registry that failed for a while, say) is built
        // again by sending the same definition.
        const failed = current.status === "TEMPLATE_STATUS_FAILED";
        if (same && !failed) {
            cli.output(`Template ${d.name} is up to date`);
            return;
        }
        const t = field(request("PUT", path, { base_template: d.base_template, source_oci_ref: d.source_oci_ref }), "template", "PUT", path);
        this.record(t);
        this.state.base_template = d.base_template;
        this.state.source_oci_ref = d.source_oci_ref;
        cli.output(same ? `Template ${d.name}'s last build failed; building it again` : `Updated template ${d.name}; building it again`);
    }

    /** Resets every state field, existing too: what the next create finds or makes decides it. */
    private clear(): void {
        this.state.template_id = undefined;
        this.state.name = undefined;
        this.state.status = undefined;
        this.state.base_template = undefined;
        this.state.source_oci_ref = undefined;
        clearPending(this.state);
        this.state.existing = undefined;
    }

    /**
     * Deletes a template: true if it was already gone. DigitalOcean refuses
     * to delete a template while it builds (409 "template has an active
     * build", seen live), so a delete waits for the build to end. The
     * looks come out of wait, which one delete shares between all the
     * templates it deletes, so a delete waits at most BUILD_WAIT_LOOKS looks
     * BUILD_WAIT_MS apart however many are building (a build took about
     * three minutes live).
     */
    private deleteTemplate(id: string, name: string | undefined, wait: { looks: number }): boolean {
        for (let look = 1; ; look++) {
            try {
                return !deleteIfExists(() => request("DELETE", `${BASE}/${id}`));
            } catch (e) {
                const f = httpFailure(e);
                if (!f || f.status !== 409 || !/active build/i.test(`${f.body} ${String(e)}`)) throw e;
                if (wait.looks <= 0) {
                    throw new Error(`Template ${name ?? id} is still building after the ${Math.round(BUILD_WAIT_LOOKS * BUILD_WAIT_MS / 60000)} minutes ` +
                        `a delete waits for builds, and DigitalOcean doesn't delete a template while it builds; delete it again once its build ends`);
                }
                wait.looks--;
                if (look === 1) cli.output(`Template ${name ?? id} is still building; waiting for the build to end to delete it`);
                sleep(BUILD_WAIT_MS);
                try { request("GET", `${BASE}/${id}`); } catch (_e) { /* only a look; the next delete tells */ }
            }
        }
    }

    override delete(): void {
        if (leaveAdopted(this.state.existing, `template ${this.state.name}`, "delete")) {
            this.clear();
            return;
        }
        // Every template a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        let lostDeleted = 0;
        const wait = { looks: BUILD_WAIT_LOOKS };
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.template_id === this.state.template_id) continue;
            this.deleteTemplate(lost.template_id, lost.name, wait);
            lostDeleted++;
            cli.output(`Deleted template ${lost.name}, which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.template_id) {
            if (lostDeleted === 0) cli.output("No template to delete");
        } else {
            const gone = this.deleteTemplate(this.state.template_id, this.state.name, wait);
            cli.output(gone ? `Template ${this.state.name} not found (already deleted)` : `Deleted template ${this.state.name}`);
        }
        this.clear();
    }

    private builds(): any[] {
        const list = listPages(`${BASE}/${this.state.template_id}/builds`, "builds");
        return list.sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at)));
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
                cli.output(`Template ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.record(found[0]);
            this.state.existing = undefined;
            this.recordSent(this.state.pending_digest);
            clearPending(this.state);
        }
        if (!this.state.template_id) return false;
        const t = getOrNone(`${BASE}/${this.state.template_id}`, "template");
        if (!t) {
            cli.output(`Template ${this.state.name} is gone`);
            return false;
        }
        this.record(t);
        if (t.status === "TEMPLATE_STATUS_FAILED") {
            const why = this.builds()[0]?.error;
            throw new Error(`Template ${this.state.name} failed to build${why ? `: ${why}` : ""}`);
        }
        if (t.status !== "TEMPLATE_STATUS_READY") {
            cli.output(`Template ${this.state.name} is ${t.status}`);
            return false;
        }
        return true;
    }

    /** Prints the template. */
    @action()
    get(_args?: Args): void {
        const path = `${BASE}/${requireId(this.state.template_id, "template")}`;
        cli.output(JSON.stringify(field(request("GET", path), "template", "GET", path), null, 2));
    }

    /** Lists the template's builds, newest first. */
    @action()
    listBuilds(_args?: Args): void {
        requireId(this.state.template_id, "template");
        const builds = this.builds();
        if (builds.length === 0) cli.output("No builds");
        for (const b of builds) cli.output(`${b.build_id}\t${b.status}\t${b.created_at}${b.error ? `\t${b.error}` : ""}`);
    }
}
