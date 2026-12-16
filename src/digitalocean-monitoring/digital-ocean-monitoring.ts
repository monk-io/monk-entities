import cli from "cli";
import { action, Args, MonkEntity } from "monkec/base";
import { deleteIfExists, httpFailure, ensureOwned, leaveAdopted } from "monkec/resilience";
import { request, field, listAll, createOnce, findPending, clearPending, secretValue, Created, FindCreated, PendingCreate } from "monkec/digitalocean";

// ownership: state-only, an alert policy has no labels or metadata (its tags
// pick the droplets it watches), and its description is the alert text and
// the key it is found by; one found before the create is someone else's.

/** A Slack channel to notify. */
export interface SlackChannel {
    /** @description Channel, e.g. #alerts */
    channel: string;
    /** @description Secret holding the channel's incoming webhook URL (list it in permitted-secrets) */
    url_secret_ref?: string;
    /** @description Deprecated: the webhook URL itself; use url_secret_ref */
    url?: string;
}

export interface DigitalOceanMonitoringDefinition {
    /** @description Name of the alert policy; its description is "Alert policy for <name>" unless alert_description is given */
    name: string;
    /** @description Description shown in alerts (default: "Alert policy for <name>") */
    alert_description?: string;
    /** @description What to watch, e.g. v1/insights/droplet/cpu; DigitalOcean's API reference lists them (alert policy "type") */
    metric_type: string;
    /** @description GreaterThan or LessThan */
    compare: string;
    /** @description Threshold */
    value: number;
    /** @description 5m, 10m, 30m or 1h */
    window: string;
    /** @description IDs of the resources to watch (or give tags) */
    entities?: string[];
    /** @description Droplet tags whose droplets to watch */
    tags?: string[];
    /** @description Emails to notify (default: the account's, if verified) */
    emails?: string[];
    /** @description Slack channels to notify */
    slack_channels?: SlackChannel[];
    /** @description Whether the policy alerts (default true) */
    enabled?: boolean;
    /**
     * @description No longer supported: false made a fake policy and nothing in
     * DigitalOcean, so it is refused; kept so definitions that set it to true
     * still load
     */
    create_when_missing?: boolean;
    /**
     * @description Use a policy with this description and metric that
     * someone else made, as it is: Monk never changes or deletes it. Without
     * it, such a policy is refused
     */
    adopt?: boolean;
}

export interface DigitalOceanMonitoringState extends PendingCreate {
    /** @description Alert policy UUID */
    uuid?: string;
    /** @description Name */
    name?: string;
    /** @description Description */
    alert_description?: string;
    /** @description Metric type */
    metric_type?: string;
    /** @description Whether the policy alerts */
    enabled?: boolean;
    /** @description Whether it is adopted (someone else's, adopt: true); then it is never changed, and left in place on delete */
    existing?: boolean;
    /** @description When a create whose answer was lost was sent (ms), until the policy is found */
    create_sent?: number;
    /** @description Unused here: alert policies are created as defined (part of the shared lost-create state) */
    pending_digest?: string;
    /**
     * @description No longer used: older versions kept the Slack webhook URLs
     * here, which are secrets. Cleared whenever the policy is read; kept so
     * state written by older versions still loads
     */
    slack_channels?: unknown;
}

const ALERTS = "/v2/monitoring/alerts";
const METRICS = "/v2/monitoring/metrics";

/** The query parameters each metric takes, besides start and end. */
const METRIC_PARAMS: Record<string, string[]> = {};
for (const m of ["cpu", "filesystem_free", "filesystem_size", "load_1", "load_5", "load_15", "memory_cached", "memory_free", "memory_total", "memory_available"]) {
    METRIC_PARAMS[`droplet/${m}`] = ["host_id"];
}
METRIC_PARAMS["droplet/bandwidth"] = ["host_id", "interface", "direction"];
for (const m of ["memory_percentage", "cpu_percentage", "restart_count"]) METRIC_PARAMS[`apps/${m}`] = ["app_id", "app_component?"];
for (const m of [
    "frontend_connections_current", "frontend_connections_limit", "frontend_cpu_utilization",
    "frontend_firewall_dropped_bytes", "frontend_firewall_dropped_packets", "frontend_http_responses",
    "frontend_http_requests_per_second", "frontend_network_throughput_http", "frontend_network_throughput_udp",
    "frontend_network_throughput_tcp", "frontend_nlb_tcp_network_throughput", "frontend_nlb_udp_network_throughput",
    "frontend_tls_connections_current", "frontend_tls_connections_limit", "frontend_tls_connections_exceeding_rate_limit",
    "droplets_http_session_duration_avg", "droplets_http_session_duration_50p", "droplets_http_session_duration_95p",
    "droplets_http_response_time_avg", "droplets_http_response_time_50p", "droplets_http_response_time_95p",
    "droplets_http_response_time_99p", "droplets_queue_size", "droplets_http_responses", "droplets_connections",
    "droplets_health_checks", "droplets_downtime",
]) METRIC_PARAMS[`load_balancer/${m}`] = ["lb_id"];
for (const m of ["current_instances", "target_instances", "current_cpu_utilization", "target_cpu_utilization", "current_memory_utilization", "target_memory_utilization"]) {
    METRIC_PARAMS[`droplet_autoscale/${m}`] = ["autoscale_pool_id"];
}
for (const m of ["cpu_usage", "memory_usage", "disk_usage"]) METRIC_PARAMS[`database/mysql/${m}`] = ["db_id", "aggregate"];
METRIC_PARAMS["database/mysql/load"] = ["db_id", "metric", "aggregate"];
for (const m of ["threads_connected", "threads_created_rate", "threads_active", "index_vs_sequential_reads"]) METRIC_PARAMS[`database/mysql/${m}`] = ["db_id"];
METRIC_PARAMS["database/mysql/op_rates"] = ["db_id", "metric"];
METRIC_PARAMS["database/mysql/schema_throughput"] = ["db_id", "schema", "metric"];
METRIC_PARAMS["database/mysql/schema_latency"] = ["db_id", "schema", "metric"];

/** Seconds since the epoch, from a number of seconds or a date. */
function unixTime(v: unknown): string {
    const s = String(v);
    if (/^\d+$/.test(s)) return s;
    const ms = Date.parse(s);
    if (isNaN(ms)) throw new Error(`not a time: ${s} (give UNIX seconds or an ISO date)`);
    return String(Math.floor(ms / 1000));
}

function withoutWebhookUrls(policy: any): any {
    const out = { ...policy };
    if (out.alerts?.slack) {
        out.alerts = { ...out.alerts, slack: out.alerts.slack.map((s: any) => ({ ...s, url: s.url ? "(hidden)" : s.url })) };
    }
    return out;
}

/**
 * @description DigitalOcean Monitoring alert policy entity.
 * One alert policy (`/v2/monitoring/alerts`): a metric, a threshold, the
 * resources it watches, and who is notified (emails, Slack). Also reads
 * metrics through the `metrics` action.
 *
 * A policy with the same description and metric that this entity didn't
 * make is refused, unless `adopt: true`: then it is used as it is, never
 * changed, and left in place on delete.
 *
 * ## Secrets
 * - Reads: Slack webhook URLs from `slack_channels[].url_secret_ref`
 * - Writes: none
 *
 * ## State Fields for Composition
 * - `state.uuid` - Alert policy UUID
 */
export class DigitalOceanMonitoring extends MonkEntity<DigitalOceanMonitoringDefinition, DigitalOceanMonitoringState> {

    /**
     * A create whose answer was lost waits for an update to send it again;
     * the runtime must not skip that update because the definition is the same.
     */
    protected override isIdempotentUpdateEnabled(): boolean {
        return this.state.create_sent == null;
    }
    static readonly readiness = { period: 10, initialDelay: 2, attempts: 30 };

    private description(): string {
        // The earlier version's default, kept so its policies are found again.
        return this.definition.alert_description || `Alert policy for ${this.definition.name}`;
    }

    private emails(): string[] {
        if (this.definition.emails?.length) return [...this.definition.emails];
        const account = request("GET", "/v2/account")?.account;
        if (!account?.email) throw new Error("no emails given, and the DigitalOcean account has no email; set emails");
        if (!account.email_verified) throw new Error("no emails given, and the account's email is not verified; set emails");
        return [account.email];
    }

    private slack(): any[] {
        return (this.definition.slack_channels || []).map((s) => {
            if (s.url_secret_ref) return { channel: s.channel, url: secretValue(s.url_secret_ref, `Slack webhook URL of ${s.channel}`) };
            if (!s.url) throw new Error(`Slack channel ${s.channel} needs url_secret_ref`);
            return { channel: s.channel, url: s.url };
        });
    }

    /** The Slack webhook URLs a body carries: secrets, hidden from what a request fails with. */
    private hooks(body: any): string[] {
        return (body?.alerts?.slack || []).map((s: any) => s.url).filter((u: unknown) => typeof u === "string" && u !== "");
    }

    private body(): any {
        const d = this.definition;
        if (d.create_when_missing === false) {
            throw new Error("create_when_missing: false is gone (it made a fake policy, not a DigitalOcean one); remove it");
        }
        // DigitalOcean takes a policy that names no entities or tags, and the
        // older version made such policies (its example had two), so it is
        // made as it is defined, with a note.
        if (!(d.entities?.length) && !(d.tags?.length)) {
            cli.output(`Alert policy ${d.name} names no entities or tags: set entities or tags for what it watches`);
        }
        return {
            type: d.metric_type,
            description: this.description(),
            compare: d.compare,
            value: d.value,
            window: d.window,
            entities: d.entities || [],
            tags: d.tags || [],
            alerts: { email: this.emails(), slack: this.slack() },
            enabled: d.enabled !== false,
        };
    }

    /**
     * How createOnce and findPending find the policy a create made: by its
     * description and metric. A policy carries no creation time and no
     * place for a marker, so one found after a lost create is taken as the
     * create's: before the create was sent, none was there (one that was is
     * refused, or adopted with adopt: true).
     */
    private lookup(): FindCreated<any> {
        const want = this.description();
        return {
            find: () => listAll(ALERTS, "policies").filter((p: any) => p.description === want && p.type === this.definition.metric_type),
            owned: () => true,
        };
    }

    private remember(p: any): void {
        this.state.uuid = p.uuid;
        this.state.name = this.definition.name;
        this.state.alert_description = p.description;
        this.state.metric_type = p.type;
        this.state.enabled = p.enabled;
        // Older versions kept the Slack webhook URLs here.
        this.state.slack_channels = undefined;
    }

    override create(): void {
        const body = this.body();
        const what = `alert policy ${this.description()}`;
        // A policy with this description and metric that isn't this
        // entity's is refused, or used as it is with adopt: true. A create
        // whose answer is lost is looked for, and left pending for the
        // readiness check while it can't be told.
        const sent: { made?: Created<any> } = {};
        const send = (): any => {
            sent.made = createOnce(this.state, {
                what,
                ...this.lookup(),
                post: () => field(request("POST", ALERTS, body, { hide: this.hooks(body) }), "policy", "POST", ALERTS),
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
                find: () => (this.lookup().find() as any[])[0],
                create: send,
                owner: this.path,
                adopt: this.definition.adopt,
                // Older versions recorded no owner: a policy in state is the entity's.
                ownedBefore: !!this.state.uuid && !this.state.existing,
                what,
            }));
        }
        // Unknown yet whether a create whose answer was lost made it: the
        // readiness check looks for it.
        if (sent.made?.pending) return;
        this.remember(sent.made?.resource ?? found);
        this.state.existing = existing || undefined;
        if (existing) {
            // Someone's policy: who it notifies is theirs to change.
            cli.output(`Alert policy ${this.description()} is adopted: used as it is, never changed, and left in place on delete. ` +
                `Give alert_description to make a policy of this entity's own`);
        } else {
            cli.output(`Created alert policy ${this.description()} (${this.state.uuid})`);
        }
    }

    override update(): void {
        if (!this.state.uuid) {
            this.create();
            return;
        }
        if (leaveAdopted(this.state.existing, `alert policy ${this.state.alert_description}`, "update")) return;
        const path = `${ALERTS}/${this.state.uuid}`;
        const body = this.body();
        try {
            this.remember(field(request("PUT", path, body, { hide: this.hooks(body) }), "policy", "PUT", path));
            cli.output(`Updated alert policy ${this.description()}`);
        } catch (e) {
            if (httpFailure(e)?.status !== 404) throw e;
            cli.output(`Alert policy ${this.state.uuid} is gone; making it again`);
            this.state.uuid = undefined;
            this.create();
        }
    }

    override delete(): void {
        // Every policy a create whose answer was lost made, looked for a
        // while: what isn't found now is left behind.
        let lostDeleted = 0;
        for (const lost of findPending(this.state, this.lookup(), { looks: 9, delayMs: 10000 })) {
            if (lost.uuid === this.state.uuid) continue;
            deleteIfExists(() => request("DELETE", `${ALERTS}/${lost.uuid}`));
            lostDeleted++;
            cli.output(`Deleted alert policy ${lost.description}, which a create whose answer was lost made`);
        }
        clearPending(this.state);
        if (!this.state.uuid) {
            if (lostDeleted === 0) cli.output("No alert policy to delete");
            this.state.existing = undefined;
            return;
        }
        if (!leaveAdopted(this.state.existing, `alert policy ${this.state.alert_description}`, "delete")) {
            const gone = !deleteIfExists(() => request("DELETE", `${ALERTS}/${this.state.uuid}`));
            cli.output(gone ? `Alert policy ${this.state.alert_description} not found (already deleted)` : `Deleted alert policy ${this.state.alert_description}`);
        }
        this.state.uuid = undefined;
        this.state.name = undefined;
        this.state.alert_description = undefined;
        this.state.metric_type = undefined;
        this.state.existing = undefined;
        this.state.enabled = undefined;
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
                cli.output(`Alert policy ${this.description()} isn't listed yet; an update creates it again if it never is`);
                return false;
            }
            this.remember(found[0]);
            this.state.existing = undefined;
            clearPending(this.state);
        }
        if (!this.state.uuid) return false;
        const path = `${ALERTS}/${this.state.uuid}`;
        try {
            // Kept in state as read: this also clears the Slack webhook URLs
            // older versions kept there (an update, which would too, is
            // skipped while the definition is unchanged).
            this.remember(field(request("GET", path), "policy", "GET", path));
            return true;
        } catch (e) {
            if (httpFailure(e)?.status === 404) throw new Error(`alert policy ${this.state.uuid} not found`);
            throw e;
        }
    }

    /** Prints the alert policy, with Slack webhook URLs hidden. */
    @action()
    getAlertPolicy(_args?: Args): void {
        if (!this.state.uuid) throw new Error("No alert policy yet");
        const path = `${ALERTS}/${this.state.uuid}`;
        cli.output(JSON.stringify(withoutWebhookUrls(field(request("GET", path), "policy", "GET", path)), null, 2));
    }

    /** Lists all of the account's alert policies. */
    @action()
    listAlertPolicies(_args?: Args): void {
        for (const p of listAll(ALERTS, "policies")) {
            cli.output(`${p.uuid}\t${p.enabled ? "on " : "off"}\t${p.type}\t${p.compare} ${p.value} over ${p.window}\t${p.description}`);
        }
    }

    /** Lists the metrics the metrics action reads, and the arguments each takes. */
    @action()
    listMetrics(_args?: Args): void {
        for (const [m, params] of Object.entries(METRIC_PARAMS)) {
            cli.output(`${m}\t--${params.map((p) => p.replace(/^metric$/, "query_metric")).join(" --")}`);
        }
    }

    /**
     * Reads a metric for the last --minutes (default 60), or between --start
     * and --end (UNIX seconds or ISO dates), and prints each series' latest,
     * average, min and max.
     */
    @action()
    metrics(args?: Args): void {
        // --metric names the metric, so the query parameter some MySQL
        // metrics take that is also called metric (load1, select, insert...)
        // is given as --query_metric.
        const { metric, query_metric, ...rest } = args || {};
        this.readMetric(String(metric || ""), { ...rest, metric: query_metric }, {}, { metric: "query_metric" });
    }

    private readMetric(metric: string, args: Args = {}, fixed: Record<string, string> = {}, flags: Record<string, string> = {}): void {
        const params = METRIC_PARAMS[metric];
        if (!params) throw new Error(`Usage: monk do <instance>/metrics --metric=<metric> ...; list-metrics lists them${metric ? ` (no metric ${metric})` : ""}`);
        const a: Record<string, unknown> = { ...args, ...fixed };
        if (a.droplet_id && !a.host_id) a.host_id = a.droplet_id;
        const now = Math.floor(Date.now() / 1000);
        const minutes = Number(a.minutes || 60);
        const q: string[] = [
            `start=${(a.start ?? a.start_time) ? unixTime(a.start ?? a.start_time) : now - minutes * 60}`,
            `end=${(a.end ?? a.end_time) ? unixTime(a.end ?? a.end_time) : now}`,
        ];
        for (const p of params) {
            const name = p.replace(/\?$/, "");
            const v = a[name];
            if (v === undefined || v === "") {
                if (p.endsWith("?")) continue;
                throw new Error(`metric ${metric} needs --${flags[name] ?? name}`);
            }
            q.push(`${name}=${encodeURIComponent(String(v))}`);
        }
        const resp = request("GET", `${METRICS}/${metric}?${q.join("&")}`);
        const series = resp?.data?.result || [];
        if (series.length === 0) {
            cli.output(`No data for ${metric} (a droplet needs the monitoring agent installed)`);
            return;
        }
        for (const s of series) {
            const values = (s.values || []).map((v: any) => parseFloat(v[1])).filter((v: number) => !isNaN(v));
            const labels = Object.entries(s.metric || {}).map(([k, v]) => `${k}=${v}`).join(" ");
            if (values.length === 0) {
                cli.output(`${metric} ${labels}: no values`);
                continue;
            }
            const avg = values.reduce((x: number, y: number) => x + y, 0) / values.length;
            cli.output(`${metric} ${labels}: latest ${values[values.length - 1]}, avg ${avg.toFixed(2)}, ` +
                `min ${Math.min(...values)}, max ${Math.max(...values)} (${values.length} points)`);
        }
    }

    // Earlier names of droplet and app metric actions, kept working: each
    // is the metrics action with its metric (and bandwidth interface and
    // direction) given.

    /** Same as metrics --metric=droplet/cpu. */
    @action() getDropletCpuMetrics(a?: Args): void { this.readMetric("droplet/cpu", a); }
    /** Same as metrics --metric=droplet/memory_available. */
    @action() getDropletMemoryAvailable(a?: Args): void { this.readMetric("droplet/memory_available", a); }
    /** Same as metrics --metric=droplet/memory_cached. */
    @action() getDropletMemoryCached(a?: Args): void { this.readMetric("droplet/memory_cached", a); }
    /** Same as metrics --metric=droplet/memory_free. */
    @action() getDropletMemoryFree(a?: Args): void { this.readMetric("droplet/memory_free", a); }
    /** Same as metrics --metric=droplet/memory_total. */
    @action() getDropletMemoryTotal(a?: Args): void { this.readMetric("droplet/memory_total", a); }
    /** Same as metrics --metric=droplet/filesystem_free. */
    @action() getDropletFilesystemFree(a?: Args): void { this.readMetric("droplet/filesystem_free", a); }
    /** Same as metrics --metric=droplet/filesystem_size. */
    @action() getDropletFilesystemSize(a?: Args): void { this.readMetric("droplet/filesystem_size", a); }
    /** Same as metrics --metric=droplet/bandwidth --interface=public --direction=inbound. */
    @action() getDropletBandwidthInbound(a?: Args): void { this.readMetric("droplet/bandwidth", a, { interface: "public", direction: "inbound" }); }
    /** Same as metrics --metric=droplet/bandwidth --interface=public --direction=outbound. */
    @action() getDropletBandwidthOutbound(a?: Args): void { this.readMetric("droplet/bandwidth", a, { interface: "public", direction: "outbound" }); }
    /** Same as metrics --metric=droplet/bandwidth --interface=private --direction=inbound. */
    @action() getDropletPrivateBandwidthInbound(a?: Args): void { this.readMetric("droplet/bandwidth", a, { interface: "private", direction: "inbound" }); }
    /** Same as metrics --metric=droplet/bandwidth --interface=private --direction=outbound. */
    @action() getDropletPrivateBandwidthOutbound(a?: Args): void { this.readMetric("droplet/bandwidth", a, { interface: "private", direction: "outbound" }); }
    /** Same as metrics --metric=apps/cpu_percentage. */
    @action() getAppCpuPercentage(a?: Args): void { this.readMetric("apps/cpu_percentage", a); }
    /** Same as metrics --metric=apps/memory_percentage. */
    @action() getAppMemoryPercentage(a?: Args): void { this.readMetric("apps/memory_percentage", a); }
}
