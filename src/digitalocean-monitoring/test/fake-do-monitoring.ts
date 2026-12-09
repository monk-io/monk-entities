// A fake of DigitalOcean's Monitoring API: alert policies
// (/v2/monitoring/alerts), a few metrics, and the account.
import { fakeApi, json, Response } from "monk/test";

export const DO = "https://api.digitalocean.com/v2";

export const TYPES = ["v1/insights/droplet/cpu", "v1/insights/droplet/memory_utilization_percent", "v1/insights/droplet/load_5"];

export interface MonitoringState {
    policies: Map<string, any>;
    account: { email: string; email_verified: boolean };
    /** The last metric query, by its parameters. */
    queries: Array<{ path: string; query: Record<string, string> }>;
    next: number;
}

function notFound(): Response {
    return json(404, { id: "not_found", message: "The resource you were accessing could not be found." });
}

function invalid(message: string): Response {
    return json(422, { id: "unprocessable_entity", message });
}

function check(b: any): string | undefined {
    if (!TYPES.includes(b.type)) return "invalid type";
    if (!["GreaterThan", "LessThan"].includes(b.compare)) return "invalid compare";
    if (!["5m", "10m", "30m", "1h"].includes(b.window)) return "invalid window";
    if (!b.description) return "description is required";
    if (!b.alerts || !Array.isArray(b.alerts.email) || !Array.isArray(b.alerts.slack)) return "alerts needs email and slack";
    if (b.alerts.email.length === 0 && b.alerts.slack.length === 0) return "alerts needs someone to notify";
    return undefined;
}

/** Adds a policy, as if made outside the entity. */
export function addPolicy(s: MonitoringState, fields: any): any {
    const p = {
        uuid: `pppppppp-0000-4000-8000-${String(s.next++).padStart(12, "0")}`,
        type: "v1/insights/droplet/cpu", compare: "GreaterThan", value: 80, window: "5m",
        entities: [], tags: ["web"], alerts: { email: ["ops@example.com"], slack: [] }, enabled: true,
        ...fields,
    };
    s.policies.set(p.uuid, p);
    return p;
}

export const monitoring = fakeApi<MonitoringState>(DO, () => {
    const s: MonitoringState = {
        policies: new Map(), account: { email: "owner@example.com", email_verified: true }, queries: [], next: 1,
    };
    const metric = (path: string) => (req: any) => {
        s.queries.push({ path, query: req.query });
        if (!/^\d+$/.test(req.query.start || "") || !/^\d+$/.test(req.query.end || "")) return invalid("start and end must be UNIX timestamps");
        return json(200, { status: "success", data: { resultType: "matrix", result: [
            { metric: { host_id: req.query.host_id ?? "" }, values: [[1, "10"], [2, "30"], [3, "20"]] },
        ] } });
    };
    return { state: s, routes: {
        "GET /account": () => json(200, { account: { ...s.account, uuid: "acct-1", status: "active" } }),
        "GET /monitoring/alerts": () => json(200, { policies: [...s.policies.values()], links: {}, meta: { total: s.policies.size } }),
        "POST /monitoring/alerts": (req) => {
            const b = req.json();
            const bad = check(b);
            if (bad) return invalid(bad);
            return json(200, { policy: addPolicy(s, b) });
        },
        "GET /monitoring/alerts/:uuid": (req) => {
            const p = s.policies.get(req.params.uuid);
            return p ? json(200, { policy: p }) : notFound();
        },
        "PUT /monitoring/alerts/:uuid": (req) => {
            const p = s.policies.get(req.params.uuid);
            if (!p) return notFound();
            const b = req.json();
            const bad = check(b);
            if (bad) return invalid(bad);
            Object.assign(p, b);
            return json(200, { policy: p });
        },
        "DELETE /monitoring/alerts/:uuid": (req) => {
            if (!s.policies.delete(req.params.uuid)) return notFound();
            return { status: 204 };
        },
        "GET /monitoring/metrics/droplet/cpu": metric("droplet/cpu"),
        "GET /monitoring/metrics/droplet/bandwidth": metric("droplet/bandwidth"),
        "GET /monitoring/metrics/apps/cpu_percentage": metric("apps/cpu_percentage"),
        "GET /monitoring/metrics/database/mysql/load": metric("database/mysql/load"),
    } };
});
