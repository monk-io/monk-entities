// End-to-end: a PostgreSQL instance run by Monk from e2e/rds.yaml, an
// access list opening its security group to the client's address, and a
// postgres container that connects with the endpoint from the instance's
// state and the password from the Monk secret, and runs select 1.
//
// It makes a real db.t4g.micro instance (about 15 minutes, a few cents).
// RDS_E2E_CLIENT_CIDR is the address the cluster's containers reach the
// internet from, e.g. for a cluster on this machine:
//   RDS_E2E_CLIENT_CIDR=$(curl -s https://checkip.amazonaws.com)/32 \
//     monk entity test --e2e src/aws-rds
import { e2e, expect } from "monk/e2e";
import { RDSInstance } from "../instance.ts";
import { RDSAccessList } from "../access-list.ts";

e2e("a container connects to a new PostgreSQL instance with the password from Monk secrets", (c) => {
    c.load("e2e/rds.yaml", { vars: { client_cidr: c.env("RDS_E2E_CLIENT_CIDR") } });
    // Run without waiting, so what was made is deleted even if it fails.
    c.run("aws-rds-e2e/stack", { wait: false });
    c.waitReady("aws-rds-e2e/db", { timeout: 1800 });

    const db = c.entity(RDSInstance, "aws-rds-e2e/db");
    expect(db.state.existing).toBe(false);
    expect(db.state.db_instance_status).toBe("available");
    expect(db.state.db_instance_identifier).toBe(`monk-entities-test-rds-${c.id}`);
    expect(db.state.endpoint_address ?? "").toContain(`monk-entities-test-rds-${c.id}.`);
    expect(db.state.endpoint_port).toBe(5432);
    expect(db.state.created_security_group_id ?? "").toMatch(/^sg-/);

    c.waitReady("aws-rds-e2e/access", { timeout: 600 });
    const access = c.entity(RDSAccessList, "aws-rds-e2e/access");
    expect(access.state.security_group_id).toBe(db.state.created_security_group_id);

    c.waitLogs("aws-rds-e2e/probe", `db-ok ${db.state.endpoint_address}`, { timeout: 900 });

    c.do("aws-rds-e2e/db", "get-connection-info");
    c.do("aws-rds-e2e/db", "costs");

    // Delete in order: the client, its access, then the instance (and its security group).
    c.delete("aws-rds-e2e/probe");
    c.delete("aws-rds-e2e/access");
    c.delete("aws-rds-e2e/db");
});
