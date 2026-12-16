import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, ensureOwned, leaveAdopted, httpFailure } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, madeSince, FindCreated, PendingCreate } from "monkec/digitalocean";

export interface WorkspaceDefinition {
    /** @description Workspace name */
    name: string;
    /** @description Workspace description */
    workspace_description?: string;
    /**
     * @description Agents to move into the workspace (agents are never moved
     * out); not into a workspace that existed before, which is never changed
     */
    agent_uuids?: string[];
    /**
     * @description Use a workspace someone else made, as it is: never
     * changed (no agents moved into it) or deleted
     */
    adopt?: boolean;
}

export interface WorkspaceState extends PendingCreate {
    /** @description Workspace UUID */
    id?: string;
    /** @description Name */
    name?: string;
    /** @description Whether it was adopted (adopt: true): someone else's, not changed, and left in place on delete */
    existing?: boolean;
    /** @description When a create whose answer was lost was sent (ms), until the workspace is found */
    create_sent?: number;
    /** @description Unused here: a workspace is created as defined (part of the shared lost-create state) */
    pending_digest?: string;
}

const WORKSPACES = "/v2/gen-ai/workspaces";

// ownership: state-only, workspaces carry no tags, and their description is the user's

/**
 * The agents listed at path, none when it is not found. Out of the methods:
 * goja reads a catch parameter wrong in a function where any arrow function
 * uses `this`.
 */
function agentsAt(path: string): any[] {
    try {
        return listAll(path, "agents");
    } catch (e) {
        if (httpFailure(e)?.status === 404) return [];
        throw e;
    }
}

/**
 * A workspace on DigitalOcean's Agent Platform: a group of agents. Agents
 * can also join one with their own workspace_uuid.
 *
 * A workspace with the same name that someone else made is refused, unless
 * adopt: true; then it is used as it is: never changed (agent_uuids are not
 * moved into it), and left in place on delete.
 *
 * ## Secrets
 * - Reads: none (authenticated via DigitalOcean provider)
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.id` - Workspace UUID, for an agent's workspace_uuid
 */
export class Workspace extends MonkEntity<WorkspaceDefinition, WorkspaceState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    /**
     * How createOnce and findPending find the workspace a create made: by
     * its name, made since the create was sent.
     */
    private lookup(): FindCreated<any> {
        const name = this.definition.name;
        return {
            find: () => listAll(WORKSPACES, "workspaces").filter((w: any) => w.name === name && !w.deleted_at),
            owned: (w, sentAt) => madeSince(w.created_at, sentAt),
        };
    }

    override create(): void {
        const d = this.definition;
        const body: any = { name: d.name };
        if (d.workspace_description) body.description = d.workspace_description;
        if (d.agent_uuids?.length) body.agent_uuids = d.agent_uuids;
        const what = `workspace ${d.name}`;
        let pending = false;
        const { resource, existing } = ensureOwned<any>({
            what,
            // While a create whose answer was lost is unresolved, createOnce
            // looks for what it made (by name, made since it was sent).
            find: () => (this.state.create_sent != null ? undefined : (this.lookup().find() as any[])[0]),
            create: () => {
                const made = createOnce(this.state, {
                    what,
                    ...this.lookup(),
                    adopt: false,
                    post: () => field(request("POST", WORKSPACES, body), "workspace", "POST", WORKSPACES),
                });
                pending = made.pending;
                return made.resource ?? {};
            },
            owner: this.path,
            adopt: d.adopt,
            ownedBefore: !!this.state.id && !this.state.existing,
        });
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (pending) return;
        this.state.id = resource.uuid;
        this.state.name = resource.name;
        this.state.existing = existing ? true : undefined;
        if (existing) {
            cli.output(`Workspace ${d.name} is used as it is, and left in place on delete`);
            this.notMoving();
        } else {
            cli.output(`Created workspace ${d.name} (${this.state.id})`);
        }
    }

    /** Says that agent_uuids are not moved into an adopted workspace. */
    private notMoving(): void {
        if (this.definition.agent_uuids?.length) {
            cli.output(`Not moving agents into workspace ${this.definition.name}: it was adopted, and is never changed`);
        }
    }

    override update(): void {
        // An adopted one is its owner's: its name, description and agents are theirs.
        if (leaveAdopted(this.state.existing, `workspace ${this.definition.name}`, "update")) {
            this.notMoving();
            return;
        }
        if (!this.state.id) {
            this.create();
            return;
        }
        const d = this.definition;
        const path = `${WORKSPACES}/${this.state.id}`;
        const body: any = { workspace_uuid: this.state.id, name: d.name };
        if (d.workspace_description !== undefined) body.description = d.workspace_description;
        let w: any;
        try {
            w = field(request("PUT", path, body), "workspace", "PUT", path);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            this.recreate();
            return;
        }
        this.state.name = w.name;
        this.moveAgents(w);
        cli.output(`Updated workspace ${d.name}`);
    }

    /** Creates the workspace again after it was deleted outside Monk (only one the entity made). */
    private recreate(): void {
        cli.output(`Workspace ${this.state.name ?? this.state.id} is gone (deleted outside Monk); creating it again`);
        this.state.id = undefined;
        this.state.name = undefined;
        this.state.existing = undefined;
        clearPending(this.state);
        this.create();
    }

    /** Moves the defined agents that aren't in the workspace into it. */
    private moveAgents(w: any): void {
        const want = this.definition.agent_uuids || [];
        if (want.length === 0) return;
        const have = Array.isArray(w.agents)
            ? w.agents.map((a: any) => a.uuid)
            : listAll(`${WORKSPACES}/${this.state.id}/agents`, "agents").map((a: any) => a.uuid);
        const missing = want.filter((u) => !have.includes(u));
        if (missing.length === 0) return;
        const path = `${WORKSPACES}/${this.state.id}/agents`;
        request("PUT", path, { workspace_uuid: this.state.id, agent_uuids: missing });
        cli.output(`Moved agents ${missing.join(", ")} into workspace ${this.definition.name}`);
    }

    override delete(): void {
        // A workspace a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        const lost = findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 });
        clearPending(this.state);
        if (!this.state.id && lost.length > 0) {
            this.state.id = lost[0].uuid;
            this.state.name = lost[0].name;
            this.state.existing = undefined;
        }
        for (const other of lost) {
            if (other.uuid === this.state.id) continue;
            deleteIfExists(() => request("DELETE", `${WORKSPACES}/${other.uuid}`));
            cli.output(`Deleted workspace ${other.uuid}, which a create whose answer was lost made too`);
        }
        if (!this.state.id) {
            cli.output("No workspace to delete");
            this.state.existing = undefined;
            return;
        }
        if (this.state.existing) {
            leaveAdopted(true, `workspace ${this.state.name}`, "delete");
        } else {
            // DigitalOcean won't delete a workspace with agents in it; the
            // agents are someone's, so they are not moved or deleted here.
            const inside = agentsAt(`${WORKSPACES}/${this.state.id}/agents`);
            if (inside.length > 0) {
                throw new Error(`workspace ${this.state.name} still has agents (${inside.map((a: any) => a.name || a.uuid).join(", ")}); ` +
                    `delete them or move them to another workspace first`);
            }
            const gone = !deleteIfExists(() => request("DELETE", `${WORKSPACES}/${this.state.id}`));
            cli.output(gone
                ? `Workspace ${this.state.name} not found (already deleted)`
                : `Deleted workspace ${this.state.name}`);
        }
        this.state.id = undefined;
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
                cli.output(`Workspace ${this.definition.name} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.state.id = found[0].uuid;
            this.state.name = found[0].name;
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.id) return false;
        try {
            request("GET", `${WORKSPACES}/${this.state.id}`);
            return true;
        } catch (e) {
            if (httpFailure(e)?.status === 404) {
                throw new Error(this.state.existing
                    ? `workspace ${this.state.name ?? this.state.id} not found; it was adopted, and the entity doesn't make it again`
                    : `workspace ${this.state.id} not found (deleted outside Monk?); an update creates it again`);
            }
            throw e;
        }
    }

    /** Lists the agents in the workspace */
    @action()
    agents(_args?: Args): void {
        if (!this.state.id) throw new Error("No workspace yet");
        for (const a of listAll(`${WORKSPACES}/${this.state.id}/agents`, "agents")) {
            cli.output(`${a.uuid}\t${a.name}`);
        }
    }
}
