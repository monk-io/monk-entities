// D1 in the fake Cloudflare API (see ../fake-cloudflare.ts):
// /accounts/:account/d1/database. Queries answer with what setQueryAnswer()
// planted (no SQL engine). The GraphQL analytics the cost actions read is
// in fake/kv.ts (setAnalytics), which KV and D1 share.
import { Request, json } from "monk/test";
import { CFState, Route, store, ok, fail } from "./core.ts";

export interface FakeDatabase {
  uuid: string;
  name: string;
  created_at: string;
  version: string;
  num_tables: number;
  file_size: number;
  running_in_region: string;
  jurisdiction: string | null;
  read_replication: { mode: string };
  primary_location_hint?: string;
  /** The SQL it was sent, in order. */
  queries: string[];
}

export function databases(st: CFState): Map<string, FakeDatabase> {
  return store<FakeDatabase>(st, "d1_databases");
}

function uuid(st: CFState): string {
  st.seq++;
  const h = st.seq.toString(16).padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Adds a database to the fake, as someone else made it. */
export function addDatabase(st: CFState, name: string, extra: Partial<FakeDatabase> = {}): FakeDatabase {
  const db: FakeDatabase = {
    uuid: uuid(st),
    name,
    created_at: "2026-01-01T00:00:00.000Z",
    version: "production",
    num_tables: 0,
    file_size: 12288,
    running_in_region: "WEUR",
    jurisdiction: null,
    read_replication: { mode: "disabled" },
    queries: [],
    ...extra,
  };
  databases(st).set(db.uuid, db);
  return db;
}

/** What the next queries answer: the D1 query result array. */
export function setQueryAnswer(st: CFState, result: unknown[]): void {
  store(st, "d1_query").set("answer", result);
}

function view(db: FakeDatabase) {
  const { queries: _q, primary_location_hint: _p, ...rest } = db;
  return rest;
}

export function routes(st: CFState): Record<string, Route> {
  const base = "/accounts/:account/d1/database";
  const missing = (id: string) => fail(404, 7404, `The database ${id} could not be found`);
  return {
    [`GET ${base}`]: (req: Request) => {
      // D1 pages without total_pages, as the real API does.
      const name = req.query?.name;
      const all = [...databases(st).values()].filter((d) => !name || d.name.includes(name)).map(view);
      const perPage = Number(req.query?.per_page ?? 1000) || 1000;
      const page = Number(req.query?.page ?? 1) || 1;
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return json(200, {
        success: true,
        errors: [],
        messages: [],
        result: slice,
        result_info: { page, per_page: perPage, count: slice.length, total_count: all.length },
      });
    },
    [`POST ${base}`]: (req: Request) => {
      const b = req.json() ?? {};
      const name = String(b.name ?? "");
      if ([...databases(st).values()].some((d) => d.name === name)) {
        return fail(400, 7502, "A database with that name already exists");
      }
      const db = addDatabase(st, name, { jurisdiction: b.jurisdiction ?? null, primary_location_hint: b.primary_location_hint });
      st.changes.push(`POST d1_database ${name}`);
      const { file_size: _f, num_tables: _n, running_in_region: _r, read_replication: _rr, ...created } = view(db);
      return ok(created);
    },
    [`GET ${base}/:id`]: (req: Request) => {
      const db = databases(st).get(req.params.id);
      return db ? ok(view(db)) : missing(req.params.id);
    },
    [`PATCH ${base}/:id`]: (req: Request) => {
      const db = databases(st).get(req.params.id);
      if (!db) return missing(req.params.id);
      const mode = req.json()?.read_replication?.mode;
      if (mode) db.read_replication = { mode };
      st.changes.push(`PATCH d1_database ${db.name}`);
      return ok(view(db));
    },
    [`DELETE ${base}/:id`]: (req: Request) => {
      const db = databases(st).get(req.params.id);
      if (!db) return missing(req.params.id);
      databases(st).delete(db.uuid);
      st.changes.push(`DELETE d1_database ${db.name}`);
      return ok(null);
    },
    [`POST ${base}/:id/query`]: (req: Request) => {
      const db = databases(st).get(req.params.id);
      if (!db) return missing(req.params.id);
      db.queries.push(String(req.json()?.sql ?? ""));
      st.changes.push(`POST d1_query ${db.name}`);
      const answer = store(st, "d1_query").get("answer") ?? [
        { results: [], success: true, meta: { duration: 0.1, changes: 0, rows_read: 0, rows_written: 0 } },
      ];
      return ok(answer);
    },
  };
}
