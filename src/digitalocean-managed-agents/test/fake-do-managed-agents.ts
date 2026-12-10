// A fake of DigitalOcean's Managed Agents APIs, answered in the shapes of
// DigitalOcean-public.v2.yaml: the Harness Runtime (/v2/harness-runtime:
// configs, sessions, triggers, templates, regions, sandbox sizes; lists
// keyset-paged with page_size/page_token/next_page_token) and the Action
// Gateway control plane (/v2/action-gateway: MCP servers, toolbelts,
// provider credentials; MCP server and credential lists unpaged, toolbelt
// list offset-paged). Secret material is kept but never returned.
import { fakeApi, json, Request, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export interface ManagedAgentsState {
    // Harness Runtime
    configs: Map<string, any>;
    sessions: Map<string, any>;
    triggers: Map<string, any>;
    executions: Map<string, any[]>;
    templates: Map<string, any>;
    /** Reads of a template before its build moves on a step (pending, building, ready). */
    buildReads: number;
    /** Templates whose builds fail, by name, with the error. */
    failingBuilds: Map<string, string>;
    // Action Gateway
    mcp: Map<string, any>;
    /** Tool names each MCP endpoint offers. */
    remoteTools: Map<string, string[]>;
    /** Endpoints whose discovery fails. */
    unreachable: Set<string>;
    /** Reads of a server before a discovery that answered 202 finishes (0: discovery answers 200). */
    discoveryReads: number;
    /** Users who authorized connection servers. */
    authorizedUsers: Set<string>;
    /** Catalog tools and their current released version. */
    catalog: Map<string, number>;
    toolbelts: Map<string, any>;
    credentials: Map<string, any>;
    /** Request bodies sent, by route. */
    bodies: Array<{ route: string; body: any }>;
    next: number;
}

function now(): string {
    return new Date().toISOString();
}

/** A time after prev, so an update always moves updated_at. */
function later(prev: string | undefined): string {
    const t = Math.max(Date.now(), (Date.parse(prev || "") || 0) + 1);
    return new Date(t).toISOString();
}

function err(status: number, id: string, message: string): Response {
    return json(status, { id, message });
}

const notFound = () => err(404, "not_found", "The resource you were accessing could not be found.");
const bad = (m: string) => err(400, "bad_request", m);
const conflict = (m: string) => err(409, "conflict", m);

function uuid(s: ManagedAgentsState): string {
    return `0190aaaa-0000-7000-8000-${String(s.next++).padStart(12, "0")}`;
}

/** A 64-hex digest of a text, as content_hash is. */
function hex64(text: string): string {
    let out = "";
    for (let round = 0; round < 8; round++) {
        let h = 0x811c9dc5 ^ round;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        out += h.toString(16).padStart(8, "0");
    }
    return out;
}

/** One page of a keyset-paged list; the token is the offset. */
function keyset(req: Request, items: any[], key: string): Response {
    const size = Number(req.query.page_size || 50);
    if (!(size >= 1) || size > 200) return bad("page_size must be 1 to 200");
    const from = req.query.page_token ? Number(req.query.page_token) : 0;
    if (isNaN(from)) return bad("invalid page_token");
    const page = items.slice(from, from + size);
    const more = from + size < items.length;
    return json(200, { [key]: page, next_page_token: more ? String(from + size) : "" });
}

const NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- configs

function configSummary(c: any): any {
    const { manifest: _m, credentials: _c, insights: _i, ...rest } = c;
    return rest;
}

/** Adds an Environment Config, as if made outside the entity. */
export function addConfig(s: ManagedAgentsState, name: string, manifestYaml: string, createdAt = now()): any {
    const c: any = {
        id: uuid(s), name, agentspec_schema_version: "agents.digitalocean.com/flat.v1",
        manifest: { spec: { runtime: { adapter: "opencode" } } },
        content_hash: hex64(manifestYaml), created_by: "user-1", created_at: createdAt, updated_at: createdAt,
        credentials: [],
    };
    s.configs.set(c.id, { config: c, manifest_yaml: manifestYaml, deleted: false });
    return c;
}

function activeConfigs(s: ManagedAgentsState): any[] {
    return [...s.configs.values()].filter((x) => !x.deleted).map((x) => x.config);
}

// ---------------------------------------------------------------- triggers

function shownTrigger(t: any): any {
    const { _secret: _a, _template: _b, _email: _c, _slack: _d, ...rest } = t;
    if (t._template !== undefined) rest.session_template = t._template.replace(/value:\s*"[^"]*"/g, "value: REDACTED");
    return rest;
}

function triggerOutput(o: any): { read: any; email?: string; slack?: string } | string {
    if (!o || !["none", "email", "slack"].includes(o.mode)) return "output.mode must be none, email or slack";
    if (o.mode === "email" && (!o.email || o.slack)) return "output.email is required for mode email";
    if (o.mode === "slack" && (!o.slack?.webhook_url || o.email)) return "output.slack.webhook_url is required for mode slack";
    if (o.mode === "none" && (o.email || o.slack)) return "no destination for mode none";
    if (o.mode === "slack" && !o.slack.webhook_url.startsWith("https://hooks.slack.com/services/")) return "invalid slack webhook url";
    return {
        read: { mode: o.mode, email_configured: o.mode === "email", slack_configured: o.mode === "slack" },
        email: o.email, slack: o.slack?.webhook_url,
    };
}

function liveTriggers(s: ManagedAgentsState): any[] {
    return [...s.triggers.values()].filter((t) => !t._deleted);
}

// ---------------------------------------------------------------- templates

const BASES = ["coding-base", "coding-claude-code", "coding-codex", "coding-hermes", "coding-opencode", "langgraph"];

function imageOf(ref: string): any {
    const [repoPart, tag] = ref.split(":");
    const slash = repoPart.indexOf("/");
    return { registry: repoPart.slice(0, slash), repository: repoPart.slice(slash + 1), tag: tag || "latest", digest: "" };
}

function startBuild(s: ManagedAgentsState, t: any, body: any): void {
    t.spec = { base_template: body.base_template, image: imageOf(body.source_oci_ref) };
    t.status = "TEMPLATE_STATUS_PENDING";
    t.updated_at = now();
    t._reads = 0;
    t._builds.push({ build_id: uuid(s), template_id: t.template_id, name: t.name, spec: t.spec, status: "PENDING", error: "", created_at: now(), updated_at: now() });
}

function advanceBuild(s: ManagedAgentsState, t: any): void {
    if (t.status === "TEMPLATE_STATUS_READY" || t.status === "TEMPLATE_STATUS_FAILED") return;
    t._reads++;
    const build = t._builds[t._builds.length - 1];
    if (t._reads >= s.buildReads * 2) {
        const why = s.failingBuilds.get(t.name);
        t.status = why ? "TEMPLATE_STATUS_FAILED" : "TEMPLATE_STATUS_READY";
        build.status = why ? "FAILED" : "SUCCEEDED";
        build.error = why || "";
    } else if (t._reads >= s.buildReads) {
        t.status = "TEMPLATE_STATUS_BUILDING";
        build.status = "BUILDING";
    }
}

function shownTemplate(t: any): any {
    const { _reads: _a, _builds: _b, ...rest } = t;
    return rest;
}

// ---------------------------------------------------------------- MCP servers

function shownServer(m: any): any {
    const { _apiKey: _a, _clientSecret: _b, _tools: _c, _pendingReads: _d, ...rest } = m;
    return rest;
}

function discover(s: ManagedAgentsState, m: any): void {
    if (s.unreachable.has(m.endpoint)) {
        m.syncStatus = "failed";
        m.syncError = "dial tcp: connection refused";
        return;
    }
    const names = s.remoteTools.get(m.endpoint) || ["get_page", "search"];
    for (const name of names) {
        if (!m._tools.some((t: any) => t.name === name)) {
            m._tools.push({ name, toolSlug: `${m.serverRef}_${name}`, description: `The ${name} tool.`, enabled: false, quarantined: false, quarantineReason: "" });
        }
    }
    m._tools.sort((a: any, b: any) => a.name.localeCompare(b.name));
    m.syncStatus = "ok";
    m.syncError = "";
    m.lastSyncedAt = now();
    m.protocolVersion = "2025-06-18";
    m.toolCount = m._tools.length;
    m.updatedAt = now();
}

/** Adds an MCP server, as if registered outside the entity. */
export function addServer(s: ManagedAgentsState, ref: string, endpoint: string, createdAt = now()): any {
    const m: any = {
        serverRef: ref, endpoint, transport: "streamable_http", credentialRefSource: "none", credentialRef: "",
        syncStatus: "pending", syncError: "", lastSyncedAt: "", protocolVersion: "", toolCount: 0,
        createdAt, updatedAt: createdAt, description: "", oauth_authorize_url: "", oauth_scopes: [],
        oauth_authorization_ttl_seconds: "0", _tools: [],
    };
    s.mcp.set(ref, m);
    return m;
}

// ---------------------------------------------------------------- toolbelts

function latest(tb: any): any {
    return tb.versions[tb.versions.length - 1];
}

/** Members as the API keeps them: <slug>@<version>, sorted, or an error. */
function members(s: ManagedAgentsState, tools: string[], held?: Map<string, string>): string[] | string {
    const out = new Map<string, string>();
    for (const entry of tools) {
        const at = entry.lastIndexOf("@");
        const slug = at > 0 ? entry.slice(0, at) : entry;
        const pin = at > 0 ? entry.slice(at + 1) : undefined;
        const current = s.catalog.get(slug);
        if (current === undefined) return `${slug} is not an active catalog tool`;
        if (pin !== undefined && pin !== String(current)) return `${slug}: pin ${pin} differs from the current released version ${current}`;
        if (held?.has(slug) && pin !== undefined && held.get(slug) !== pin) return `${slug}: pin ${pin} differs from the version the toolbelt holds`;
        out.set(slug, held?.get(slug) ?? String(current));
    }
    return [...out.entries()].map(([k, v]) => `${k}@${v}`).sort();
}

function held(tb: any): Map<string, string> {
    const m = new Map<string, string>();
    for (const e of latest(tb).tools) {
        const at = e.lastIndexOf("@");
        m.set(e.slice(0, at), e.slice(at + 1));
    }
    return m;
}

function newVersion(tb: any, tools: string[]): any {
    const prev = latest(tb);
    const v = {
        ...prev, version: String(Number(prev.version) + 1), tools, tool_count: tools.length,
        reference: `${prev.name}@${Number(prev.version) + 1}`, created_at: now(), updated_at: now(),
    };
    tb.versions.push(v);
    return v;
}

function details(_s: ManagedAgentsState, v: any): any[] {
    return v.tools.map((e: string) => {
        const at = e.lastIndexOf("@");
        const slug = e.slice(0, at);
        const us = slug.indexOf("_");
        return { tool_slug: slug, name: slug.slice(us + 1), title: slug, description: "", provider: slug.slice(0, us), category: "", version: Number(e.slice(at + 1)) };
    });
}

/** Adds a toolbelt, as if made outside the entity. */
export function addToolbelt(s: ManagedAgentsState, name: string, tools: string[], createdAt = now()): any {
    const v = {
        name, version: "1", display_name: "", description: "", tools, status: "active",
        reference: `${name}@1`, reference_latest: name, tool_count: tools.length, created_at: createdAt, updated_at: createdAt,
    };
    s.toolbelts.set(name, { versions: [v], deleted: false });
    return v;
}

// ---------------------------------------------------------------- credentials

function shownCredential(c: any): any {
    const { _apiKey: _a, _clientSecret: _b, _clientId: _c, _params: _d, _mcp: _e, ...rest } = c;
    return rest;
}

/** Adds a provider credential, as if made outside the entity. */
export function addCredential(s: ManagedAgentsState, provider: string, displayName: string, createdAt = now()): any {
    const c = {
        id: uuid(s), provider, display_name: displayName, kind: "PROVIDER_CREDENTIAL_KIND_API_KEY", base_url: "",
        status: "PROVIDER_CREDENTIAL_STATUS_ACTIVE", created_at: createdAt, updated_at: createdAt,
        owning_user_id: "do-user-1", reusable_by_team: false, scope: "user", redirect_url: "", _apiKey: "someone-elses-key",
    };
    s.credentials.set(c.id, c);
    return c;
}

/** Credentials the list shows: not deleted, and not managed by an MCP server registration. */
function liveCredentials(s: ManagedAgentsState): any[] {
    return [...s.credentials.values()].filter((c) => c.status !== "PROVIDER_CREDENTIAL_STATUS_DELETED" && !c._mcp);
}

function body(s: ManagedAgentsState, route: string, req: Request): any {
    const b = req.json();
    s.bodies.push({ route, body: b });
    return b;
}

export const managedAgents = fakeApi<ManagedAgentsState>(DO, () => {
    const s: ManagedAgentsState = {
        configs: new Map(), sessions: new Map(), triggers: new Map(), executions: new Map(), templates: new Map(),
        buildReads: 2, failingBuilds: new Map(),
        mcp: new Map(), remoteTools: new Map(), unreachable: new Set(), discoveryReads: 0, authorizedUsers: new Set(),
        catalog: new Map([["exa_web_search", 1], ["exa_web_fetch", 1], ["jira_create_issue", 2]]),
        toolbelts: new Map(), credentials: new Map(), bodies: [], next: 1,
    };
    return { state: s, routes: {
        // ------------------------------------------------ Harness Runtime: configs
        "GET /harness-runtime/configs": (req) => {
            const q = String(req.query.search || "").toLowerCase();
            const list = activeConfigs(s).filter((c) => !q || c.name.toLowerCase().includes(q)).map(configSummary);
            return keyset(req, list, "configs");
        },
        "POST /harness-runtime/configs": (req) => {
            const b = body(s, "POST /harness-runtime/configs", req);
            if (!b.name || !NAME.test(b.name)) return err(400, "bad_request", "invalid name");
            if (!b.manifest_yaml || typeof b.manifest_yaml !== "string") return bad("manifest_yaml is required");
            if (b.manifest_yaml.includes("${secret:")) return bad("invalid environment spec");
            // As a validator may: the error quotes the spec it refused.
            if (b.manifest_yaml.includes("adapter: broken")) return bad(`invalid environment spec: unknown adapter in ${JSON.stringify(b.manifest_yaml)}`);
            for (const k of Object.keys(b)) if (!["name", "manifest_yaml", "insights"].includes(k)) return bad(`unknown field ${k}`);
            if (activeConfigs(s).some((c) => c.name.toLowerCase() === b.name.toLowerCase())) return conflict("an active config with this name already exists");
            const c = addConfig(s, b.name, b.manifest_yaml);
            if (b.insights) c.insights = b.insights;
            return json(201, { config: c });
        },
        "GET /harness-runtime/configs/:id": (req) => {
            const c = s.configs.get(req.params.id);
            if (!c || c.deleted) return notFound();
            return json(200, { config: c.config });
        },
        "DELETE /harness-runtime/configs/:id": (req) => {
            const c = s.configs.get(req.params.id);
            if (!c || c.deleted) return notFound();
            const busy = [...s.sessions.values()].some((x) => x.config_id === req.params.id &&
                !["SESSION_STATUS_DESTROYED", "SESSION_STATUS_FAILED"].includes(x.status));
            if (busy) return conflict("Config still has active sessions");
            c.deleted = true;
            return { status: 204 };
        },
        "GET /harness-runtime/configs/:id/sessions": (req) => {
            const c = s.configs.get(req.params.id);
            if (!c) return notFound();
            const all = req.query.status === "SESSION_STATUS_ALL";
            const list = [...s.sessions.values()].filter((x) => x.config_id === req.params.id &&
                (all || !["SESSION_STATUS_DESTROYED", "SESSION_STATUS_FAILED"].includes(x.status)));
            return keyset(req, list, "sessions");
        },
        "POST /harness-runtime/sessions": (req) => {
            const b = body(s, "POST /harness-runtime/sessions", req);
            if (!b.name || UUID_SHAPED.test(b.name) || !b.config_id) return bad("name and config_id are required");
            const c = s.configs.get(b.config_id);
            if (!c || c.deleted) return notFound();
            if ([...s.sessions.values()].some((x) => x.name === b.name && x.status !== "SESSION_STATUS_DESTROYED")) return conflict("a live session name already exists");
            const sess = { session_id: uuid(s), name: b.name, agent_kind: "AGENT_KIND_OPENCODE", status: "SESSION_STATUS_PROVISIONING", created_at: now(), config_id: b.config_id };
            s.sessions.set(sess.session_id, sess);
            return json(200, { session: sess });
        },
        "GET /harness-runtime/regions": () => json(200, { regions: [{ slug: "atl1", is_default: false }, { slug: "ric1", is_default: true }] }),
        "GET /harness-runtime/sessions/:id/:sub": (req) => {
            if (req.params.id !== "sandbox" || req.params.sub !== "sizes") return notFound();
            return json(200, { sizes: [
                { slug: "mars-2vcpu-4gb", vcpus: 2, memory_mb: 4096, price_per_hour_usd: 0.05, price_per_month_usd: 36.5 },
                { slug: "mars-4vcpu-8gb", vcpus: 4, memory_mb: 8192, price_per_hour_usd: 0.1, price_per_month_usd: 73 },
            ] });
        },
        // ------------------------------------------------ Harness Runtime: triggers
        "GET /harness-runtime/triggers": (req) => {
            const list = liveTriggers(s).filter((t) => (!req.query.kind || t.kind === req.query.kind) &&
                (!req.query.status || t.status === req.query.status)).map(shownTrigger);
            return keyset(req, list, "triggers");
        },
        "POST /harness-runtime/triggers": (req) => {
            const b = body(s, "POST /harness-runtime/triggers", req);
            for (const k of ["kind", "name", "session_mode", "prompt_template", "output"]) if (b[k] === undefined) return bad(`${k} is required`);
            if (!NAME.test(b.name) || UUID_SHAPED.test(b.name)) return bad("invalid name");
            if (b.kind === "webhook" && (!b.webhook || b.cron)) return bad("kind webhook needs the webhook block and no cron");
            if (b.kind === "cron" && (!b.cron?.cron_expr || !b.cron?.timezone || b.webhook)) return bad("kind cron needs cron.cron_expr and cron.timezone");
            if (b.session_mode === "fresh" && (!b.session_template || b.bound_session_id)) return bad("fresh needs session_template");
            if (b.session_mode === "reuse" && (!b.bound_session_id || b.session_template)) return bad("reuse needs bound_session_id");
            if (b.session_template?.includes("${secret:")) return bad("session_template is not a well-formed manifest");
            const out = triggerOutput(b.output);
            if (typeof out === "string") return bad(out);
            if (liveTriggers(s).some((t) => t.name === b.name)) return conflict("A non-deleted trigger with this name already exists");
            const id = uuid(s);
            const t: any = {
                trigger_id: id, kind: b.kind, name: b.name, status: "active", session_mode: b.session_mode, agent_kind: "AGENT_KIND_OPENCODE",
                prompt_template: b.prompt_template, output: out.read, created_at: now(), updated_at: now(),
                _email: out.email, _slack: out.slack,
            };
            if (b.session_mode === "fresh") t._template = b.session_template;
            else t.bound_session_id = b.bound_session_id;
            const resp: any = {};
            if (b.kind === "webhook") {
                t.webhook = { provider: b.webhook.provider || "custom", webhook_url: `https://api.digitalocean.com/v2/agents/triggers/${id}/webhook` };
                t._secret = `whsec_fake_${s.next++}_secret`;
                resp.webhook_secret = t._secret;
            } else {
                t.cron = { cron_expr: b.cron.cron_expr, timezone: b.cron.timezone, next_run_at: "2026-12-04T09:00:00Z" };
            }
            s.triggers.set(id, t);
            s.executions.set(id, []);
            return json(201, { trigger: shownTrigger(t), ...resp });
        },
        "GET /harness-runtime/triggers/:id": (req) => {
            const t = s.triggers.get(req.params.id);
            if (!t || t._deleted) return notFound();
            return json(200, { trigger: shownTrigger(t) });
        },
        "PATCH /harness-runtime/triggers/:id": (req) => {
            const t = s.triggers.get(req.params.id);
            if (!t || t._deleted) return notFound();
            const b = body(s, "PATCH /harness-runtime/triggers/:id", req);
            if (b.kind !== undefined || b.webhook !== undefined) return conflict("kind and webhook.provider are immutable");
            for (const k of Object.keys(b)) {
                if (!["name", "status", "prompt_template", "output", "session_template", "bound_session_id", "cron"].includes(k)) return bad(`unknown field ${k}`);
            }
            if (b.name !== undefined && b.name !== t.name && liveTriggers(s).some((x) => x.name === b.name)) return conflict("duplicate name");
            if (b.status !== undefined && !["active", "paused"].includes(b.status)) return bad("invalid status");
            if (b.session_template !== undefined && t.session_mode !== "fresh") return bad("session_template is for fresh triggers");
            if (b.bound_session_id !== undefined && t.session_mode !== "reuse") return bad("bound_session_id is for reuse triggers");
            if (b.cron !== undefined && t.kind !== "cron") return bad("cron is for cron triggers");
            if (b.session_template?.includes("${secret:")) return bad("session_template is not a well-formed manifest");
            let out: any;
            if (b.output !== undefined) {
                out = triggerOutput(b.output);
                if (typeof out === "string") return bad(out);
            }
            if (b.name !== undefined) t.name = b.name;
            if (b.status !== undefined) t.status = b.status;
            if (b.prompt_template !== undefined) t.prompt_template = b.prompt_template;
            if (out) { t.output = out.read; t._email = out.email; t._slack = out.slack; }
            if (b.session_template !== undefined) t._template = b.session_template;
            if (b.bound_session_id !== undefined) t.bound_session_id = b.bound_session_id;
            if (b.cron !== undefined) t.cron = { ...b.cron, next_run_at: "2026-12-05T09:00:00Z" };
            t.updated_at = later(t.updated_at);
            return json(200, { trigger: shownTrigger(t) });
        },
        "DELETE /harness-runtime/triggers/:id": (req) => {
            const t = s.triggers.get(req.params.id);
            if (!t || t._deleted) return notFound();
            t._deleted = true;
            t._secret = undefined;
            return { status: 204 };
        },
        "POST /harness-runtime/triggers/:id/rotate-secret": (req) => {
            const t = s.triggers.get(req.params.id);
            if (!t || t._deleted) return notFound();
            if (t.kind !== "webhook") return conflict("The trigger is not a webhook trigger.");
            s.bodies.push({ route: "POST /harness-runtime/triggers/:id/rotate-secret", body: { grace: req.query.grace_period_seconds } });
            const grace = req.query.grace_period_seconds;
            t._secret = `whsec_fake_${s.next++}_secret`;
            return json(200, grace === "0"
                ? { webhook_secret: t._secret, previous_secret_revoked: true }
                : { webhook_secret: t._secret, previous_secret_expires_at: "2026-12-03T12:05:00Z" });
        },
        "GET /harness-runtime/triggers/:id/executions": (req) => {
            const t = s.triggers.get(req.params.id);
            if (!t) return notFound();
            const list = (s.executions.get(req.params.id) || []).filter((x) => !req.query.status || x.status === req.query.status)
                .map(({ payload: _p, output_text: _o, output_truncated: _t, ...rest }) => rest);
            return keyset(req, list, "executions");
        },
        // ------------------------------------------------ Harness Runtime: templates
        "GET /harness-runtime/templates": (req) => keyset(req, [...s.templates.values()].map(shownTemplate), "templates"),
        "POST /harness-runtime/templates": (req) => {
            const b = body(s, "POST /harness-runtime/templates", req);
            if (!b.name || !BASES.includes(b.base_template) || !b.source_oci_ref || !b.source_oci_ref.includes("/")) return bad("Invalid request.");
            const t: any = { template_id: uuid(s), name: b.name, created_at: now(), _builds: [] };
            startBuild(s, t, b);
            s.templates.set(t.template_id, t);
            return json(201, { template: shownTemplate(t) });
        },
        "GET /harness-runtime/templates/:id": (req) => {
            const t = s.templates.get(req.params.id);
            if (!t) return notFound();
            advanceBuild(s, t);
            return json(200, { template: shownTemplate(t) });
        },
        "PUT /harness-runtime/templates/:id": (req) => {
            const t = s.templates.get(req.params.id);
            if (!t) return notFound();
            const b = body(s, "PUT /harness-runtime/templates/:id", req);
            if (b.base_template !== undefined && !BASES.includes(b.base_template)) return bad("Invalid request.");
            startBuild(s, t, { base_template: b.base_template ?? t.spec.base_template, source_oci_ref: b.source_oci_ref ?? `${t.spec.image.registry}/${t.spec.image.repository}:${t.spec.image.tag}` });
            return json(200, { template: shownTemplate(t) });
        },
        "DELETE /harness-runtime/templates/:id": (req) => {
            const t = s.templates.get(req.params.id);
            if (!t) return notFound();
            // A template is not deleted while it builds (seen live).
            if (t.status === "TEMPLATE_STATUS_PENDING" || t.status === "TEMPLATE_STATUS_BUILDING") {
                return json(409, { id: "conflict", message: "template has an active build" });
            }
            s.templates.delete(req.params.id);
            return json(200, { template_id: req.params.id, deleted: true });
        },
        "GET /harness-runtime/templates/:id/builds": (req) => {
            const t = s.templates.get(req.params.id);
            if (!t) return notFound();
            return keyset(req, [...t._builds].reverse(), "builds");
        },
        // ------------------------------------------------ Action Gateway: MCP servers
        "GET /action-gateway/mcp-servers": () => json(200, {
            mcpServers: [...s.mcp.values()].sort((a, b) => a.serverRef.localeCompare(b.serverRef)).map(shownServer),
        }),
        "POST /action-gateway/mcp-servers": (req) => {
            const b = body(s, "POST /action-gateway/mcp-servers", req);
            if (!/^[a-z][a-z0-9-]{0,63}$/.test(b.serverRef || "")) return bad("invalid serverRef");
            if (!b.endpoint || !b.endpoint.startsWith("https://")) return bad("endpoint must be HTTPS");
            const src = b.credentialRefSource || "none";
            if (src === "secret" && !!b.api_key === !!b.credentialRef) return bad("set exactly one of credentialRef and api_key");
            if (src === "connection" && (!b.oauth_client_id || !b.oauth_client_secret || !b.oauth_authorize_url || !b.oauth_token_url || !b.oauth_scopes?.length)) {
                return bad("connection needs the OAuth client");
            }
            if (src === "none" && (b.api_key || b.credentialRef || b.oauth_client_id)) return bad("source none takes no credential");
            if (s.mcp.has(b.serverRef)) return conflict("serverRef is already in use");
            const m = addServer(s, b.serverRef, b.endpoint);
            m.credentialRefSource = src;
            m.credentialRef = b.credentialRef || "";
            m.description = b.description || "";
            m._apiKey = b.api_key;
            m._clientSecret = b.oauth_client_secret;
            if (src === "connection") {
                m.oauth_authorize_url = b.oauth_authorize_url;
                m.oauth_scopes = b.oauth_scopes;
                // The team's OAuth credential, managed by the registration:
                // not listed, and it takes only secret rotation.
                const cred: any = {
                    id: uuid(s), provider: `mcp-${b.serverRef}`, display_name: b.serverRef, kind: "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT",
                    base_url: "", status: "PROVIDER_CREDENTIAL_STATUS_ACTIVE", created_at: now(), updated_at: now(), owning_user_id: "do-user-1",
                    reusable_by_team: true, scope: "team", redirect_url: "", _clientSecret: b.oauth_client_secret, _clientId: b.oauth_client_id, _mcp: true,
                };
                s.credentials.set(cred.id, cred);
                m.credentialRef = cred.id;
                if (b.oauth_authorization_ttl_seconds !== undefined) m.oauth_authorization_ttl_seconds = b.oauth_authorization_ttl_seconds;
            }
            return json(200, { mcpServer: shownServer(m) });
        },
        "GET /action-gateway/mcp-servers/:ref": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            if (m._pendingReads !== undefined) {
                m._pendingReads--;
                if (m._pendingReads <= 0) {
                    m._pendingReads = undefined;
                    discover(s, m);
                }
            }
            return json(200, { mcpServer: shownServer(m) });
        },
        "PATCH /action-gateway/mcp-servers/:ref": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            const b = body(s, "PATCH /action-gateway/mcp-servers/:ref", req);
            for (const k of Object.keys(b)) if (k !== "description") return bad(`${k} can't be changed`);
            if (typeof b.description === "string") m.description = b.description;
            m.updatedAt = now();
            return json(200, { mcpServer: shownServer(m) });
        },
        "DELETE /action-gateway/mcp-servers/:ref": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            s.mcp.delete(req.params.ref);
            for (const t of m._tools) s.catalog.delete(t.toolSlug);
            for (const c of s.credentials.values()) if (c._mcp && c.id === m.credentialRef) c.status = "PROVIDER_CREDENTIAL_STATUS_DELETED";
            return json(200, { mcpServer: shownServer(m) });
        },
        "POST /action-gateway/mcp-servers/:ref/resync": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            const b = body(s, "POST /action-gateway/mcp-servers/:ref/resync", req);
            if (m.credentialRefSource === "connection") {
                if (!b.user_id) return bad("user_id is required for a connection server");
                if (!s.authorizedUsers.has(b.user_id)) {
                    return json(200, { mcpServer: shownServer(m), tools: [], pending: false, authorization: {
                        status: "requires_authorization", connect_url: "https://cloud.digitalocean.com/security/connectlinks/confirm?token=fake-consent-token",
                        verification_code: "97rwxzcy", expires_at: "2026-12-04T01:00:00Z",
                    } });
                }
            }
            if (s.discoveryReads > 0) {
                m._pendingReads = s.discoveryReads;
                return json(202, { mcpServer: shownServer(m), tools: [], pending: true, authorization: null });
            }
            discover(s, m);
            return json(200, { mcpServer: shownServer(m), tools: m._tools, pending: false, authorization: null });
        },
        "GET /action-gateway/mcp-servers/:ref/tools": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            return json(200, { tools: m._tools });
        },
        "PUT /action-gateway/mcp-servers/:ref/tools": (req) => {
            const m = s.mcp.get(req.params.ref);
            if (!m) return notFound();
            const b = body(s, "PUT /action-gateway/mcp-servers/:ref/tools", req);
            if (!Array.isArray(b.enabledToolSlugs)) return bad("enabledToolSlugs is required");
            for (const slug of b.enabledToolSlugs) if (!m._tools.some((t: any) => t.toolSlug === slug)) return bad(`unknown tool ${slug}`);
            for (const t of m._tools) {
                t.enabled = b.enabledToolSlugs.includes(t.toolSlug);
                if (t.enabled) s.catalog.set(t.toolSlug, 1);
                else s.catalog.delete(t.toolSlug);
            }
            return json(200, { tools: m._tools });
        },
        // ------------------------------------------------ Action Gateway: toolbelts
        "GET /action-gateway/toolbelts": (req) => {
            const page = Number(req.query.page || 1);
            const per = Math.min(Number(req.query.per_page || 20), 100);
            const all = [...s.toolbelts.values()].filter((tb) => !tb.deleted).map((tb) => {
                const v = latest(tb);
                return {
                    name: v.name, display_name: v.display_name, description: v.description, latest_version: v.version,
                    version_count: tb.versions.length, tool_count: v.tool_count, status: v.status, reference_latest: v.name, updated_at: v.updated_at,
                };
            }).sort((a, b) => a.name.localeCompare(b.name));
            return json(200, { toolbelts: all.slice((page - 1) * per, page * per), pagination: { page, per_page: per, total: all.length } });
        },
        "POST /action-gateway/toolbelts": (req) => {
            const b = body(s, "POST /action-gateway/toolbelts", req);
            if (!/^[a-z][a-z0-9_-]{0,63}$/.test(b.name || "") || b.name === "search") return bad("invalid name");
            if (b.display_name !== undefined && b.display_name.length > 128) return bad("display_name is too long");
            if (b.description !== undefined && b.description.length > 255) return bad("description is too long");
            const tb = s.toolbelts.get(b.name);
            if (tb && !tb.deleted) return conflict("an active toolbelt with this name exists");
            const m = members(s, b.tools || []);
            if (typeof m === "string") return bad(m);
            const v = addToolbelt(s, b.name, m);
            v.version = b.version || "1";
            v.reference = `${b.name}@${v.version}`;
            v.display_name = b.display_name || "";
            v.description = b.description || "";
            return json(200, { toolbelt: v });
        },
        "GET /action-gateway/toolbelts/:name": (req) => {
            if (req.params.name === "search") {
                const q = String(req.query.query || "");
                const list = [...s.toolbelts.values()].filter((tb) => !tb.deleted && latest(tb).name.includes(q)).map((tb) => latest(tb));
                return json(200, { toolbelts: list, next_page_token: "" });
            }
            const tb = s.toolbelts.get(req.params.name);
            if (!tb) return notFound();
            let v: any;
            if (req.query.version) {
                v = tb.versions.find((x: any) => x.version === req.query.version);
                if (!v) return notFound();
            } else {
                if (tb.deleted) return notFound();
                v = latest(tb);
            }
            return json(200, { toolbelt: v, tool_details: details(s, v), next_page_token: "" });
        },
        "DELETE /action-gateway/toolbelts/:name": (req) => {
            const tb = s.toolbelts.get(req.params.name);
            if (!tb || tb.deleted) return notFound();
            tb.deleted = true;
            for (const v of tb.versions) v.status = "deprecated";
            return json(200, { toolbelt: latest(tb) });
        },
        "POST /action-gateway/toolbelts/:name/tools/:op": (req) => {
            const tb = s.toolbelts.get(req.params.name);
            if (!tb || tb.deleted) return notFound();
            const b = body(s, `POST /action-gateway/toolbelts/:name/tools/${req.params.op}`, req);
            if (!Array.isArray(b.tools) || b.tools.length === 0) return bad("tools needs at least one");
            const have = held(tb);
            if (req.params.op === "add") {
                const m = members(s, b.tools, have);
                if (typeof m === "string") return bad(m);
                const merged = new Map(have);
                for (const e of m) {
                    const at = e.lastIndexOf("@");
                    merged.set(e.slice(0, at), e.slice(at + 1));
                }
                if (merged.size > 500) return bad("a toolbelt holds at most 500 tools");
                if (merged.size === have.size) return json(200, { toolbelt: latest(tb) });
                return json(200, { toolbelt: newVersion(tb, [...merged.entries()].map(([k, v]) => `${k}@${v}`).sort()) });
            }
            if (req.params.op === "remove") {
                const left = new Map(have);
                for (const e of b.tools) {
                    const at = e.lastIndexOf("@");
                    const slug = at > 0 ? e.slice(0, at) : e;
                    if (at > 0 && have.has(slug) && have.get(slug) !== e.slice(at + 1)) return bad(`${slug}: pin differs from the version the toolbelt holds`);
                    left.delete(slug);
                }
                if (left.size === have.size) return json(200, { toolbelt: latest(tb) });
                return json(200, { toolbelt: newVersion(tb, [...left.entries()].map(([k, v]) => `${k}@${v}`).sort()) });
            }
            return notFound();
        },
        "GET /action-gateway/tools/:slug/versions": (req) => {
            // Catalog tools only: an MCP server's tools are not listed.
            const current = s.catalog.get(req.params.slug);
            if (current === undefined || s.mcp.has(req.params.slug.split("_")[0])) return notFound();
            const versions = [];
            for (let v = current; v >= 1; v--) {
                versions.push({ tool_slug: req.params.slug, version: `v${v}`, released_at: now(), latest: v === current, previous_version: v > 1 ? `v${v - 1}` : "", breaking: false, changes: [] });
            }
            return keyset(req, versions, "versions");
        },
        // ------------------------------------------------ Action Gateway: provider credentials
        "GET /action-gateway/provider-credentials": (req) => {
            const p = String(req.query.provider || "").toLowerCase();
            const list = liveCredentials(s).filter((c) => !p || c.provider.toLowerCase() === p)
                .sort((a, b) => (a.provider + a.display_name).localeCompare(b.provider + b.display_name)).map(shownCredential);
            return json(200, { credentials: list });
        },
        "POST /action-gateway/provider-credentials": (req) => {
            const b = body(s, "POST /action-gateway/provider-credentials", req);
            if (!b.provider || !b.kind || !b.display_name) return bad("provider, kind and display_name are required");
            const has = (k: string) => b[k] !== undefined;
            if (b.kind === "PROVIDER_CREDENTIAL_KIND_API_KEY") {
                if (!b.api_key || has("client_id") || has("client_secret") || has("redirect_url")) return bad("an API key credential takes api_key only");
            } else if (b.kind === "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT") {
                if (!b.client_id || !b.client_secret || has("api_key") || has("credential_parameters")) return bad("an OAuth client needs client_id and client_secret");
            } else if (b.kind === "PROVIDER_CREDENTIAL_KIND_NONE") {
                for (const k of ["api_key", "client_id", "client_secret", "redirect_url", "base_url", "credential_parameters"]) if (has(k)) return bad(`${k} is rejected for kind NONE`);
            } else {
                return bad("invalid kind");
            }
            // Seen live: a credential of kind none is named after its MCP
            // server, whatever display_name says.
            const label = b.kind === "PROVIDER_CREDENTIAL_KIND_NONE" ? b.provider : b.display_name;
            if (liveCredentials(s).some((c) => c.provider.toLowerCase() === b.provider.toLowerCase() && c.display_name.toLowerCase() === label.toLowerCase())) {
                return conflict("a credential with this display name exists for the provider");
            }
            const c: any = {
                id: uuid(s), provider: b.provider, display_name: label, kind: b.kind, base_url: b.base_url || "",
                status: "PROVIDER_CREDENTIAL_STATUS_ACTIVE", created_at: now(), updated_at: now(), owning_user_id: "do-user-1",
                reusable_by_team: !!b.reusable_by_team, scope: b.reusable_by_team ? "team" : "user", redirect_url: b.redirect_url || "",
                _apiKey: b.api_key, _clientSecret: b.client_secret, _clientId: b.client_id, _params: b.credential_parameters,
            };
            s.credentials.set(c.id, c);
            return json(200, { credential: shownCredential(c), revoked_connections: 0 });
        },
        "GET /action-gateway/provider-credentials/:id": (req) => {
            const c = s.credentials.get(req.params.id);
            if (!c || c.status === "PROVIDER_CREDENTIAL_STATUS_DELETED") return notFound();
            return json(200, { credential: shownCredential(c), revoked_connections: 0 });
        },
        "PATCH /action-gateway/provider-credentials/:id": (req) => {
            const c = s.credentials.get(req.params.id);
            if (!c || c.status === "PROVIDER_CREDENTIAL_STATUS_DELETED") return notFound();
            const b = body(s, "PATCH /action-gateway/provider-credentials/:id", req);
            if (Object.keys(b).length === 0) return bad("nothing to update");
            if (c.kind === "PROVIDER_CREDENTIAL_KIND_NONE") return bad(`invalid OAuth connection request: credential "${c.id}" is of kind none, which cannot be updated`);
            for (const k of Object.keys(b)) {
                if (!["display_name", "api_key", "client_id", "client_secret", "base_url", "credential_parameters", "reusable_by_team"].includes(k)) return bad(`${k} can't be changed`);
                if (c._mcp && !["client_id", "client_secret", "api_key"].includes(k)) return bad("a credential managed by an MCP server registration takes only secret rotation");
            }
            if (b.api_key !== undefined && c.kind !== "PROVIDER_CREDENTIAL_KIND_API_KEY") return bad("api_key is only for API-key credentials");
            if (c.kind === "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT" && (b.client_secret !== undefined || b.base_url !== undefined) && b.client_id !== c._clientId) {
                return bad("client_id must match the registered client ID");
            }
            if (b.reusable_by_team === false) return bad("sharing can't be undone");
            if (b.display_name !== undefined && liveCredentials(s).some((x) => x.id !== c.id && x.provider === c.provider && x.display_name.toLowerCase() === b.display_name.toLowerCase())) {
                return conflict("duplicate display name");
            }
            if (b.display_name !== undefined) c.display_name = b.display_name;
            if (b.api_key !== undefined) c._apiKey = b.api_key;
            if (b.client_secret !== undefined) c._clientSecret = b.client_secret;
            if (b.base_url !== undefined) c.base_url = b.base_url;
            if (b.credential_parameters !== undefined) c._params = b.credential_parameters;
            if (b.reusable_by_team) { c.reusable_by_team = true; c.scope = "team"; }
            c.updated_at = later(c.updated_at);
            return json(200, { credential: shownCredential(c), revoked_connections: 0 });
        },
        "DELETE /action-gateway/provider-credentials/:id": (req) => {
            const c = s.credentials.get(req.params.id);
            if (!c || c.status === "PROVIDER_CREDENTIAL_STATUS_DELETED") return notFound();
            c.status = "PROVIDER_CREDENTIAL_STATUS_DELETED";
            c.updated_at = now();
            return json(200, { credential: shownCredential(c), revoked_connections: 0 });
        },
    } };
});
