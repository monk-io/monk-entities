// A fake Secrets Manager JSON API for the aws-secrets-manager package's
// tests. Every call is a POST to / told apart by its X-Amz-Target header.
// Creates and value writes carried out with a ClientRequestToken seen
// before are not repeated, as by Secrets Manager.
import { fakeApi, json, Request, Response } from "monk/test";

export const SECRETS = "https://secretsmanager.us-east-1.amazonaws.com";

export interface FakeSecret {
    ARN: string;
    Name: string;
    Description?: string;
    KmsKeyId?: string;
    Tags: Record<string, string>;
    /** Version ID -> value. */
    versions: Map<string, string>;
    current: string;
    DeletedDate?: number;
}

export interface SecretsState {
    secrets: Map<string, FakeSecret>; // by name
    next: number;
    /** The calls that changed something, in order: "CreateSecret app/db", ... */
    changes: string[];
}

function error(type: string, message: string, status = 400): Response {
    return json(status, { __type: type, message });
}

function header(req: Request, name: string): string {
    for (const k of Object.keys(req.headers ?? {})) if (k.toLowerCase() === name) return req.headers[k];
    return "";
}

function find(s: SecretsState, id: string): FakeSecret | undefined {
    if (!id) return undefined;
    for (const x of s.secrets.values()) if (x.ARN === id || x.Name === id) return x;
    return undefined;
}

function describe(x: FakeSecret): any {
    const out: any = {
        ARN: x.ARN,
        Name: x.Name,
        Tags: Object.entries(x.Tags).map(([Key, Value]) => ({ Key, Value })),
        VersionIdsToStages: { [x.current]: ["AWSCURRENT"] },
    };
    if (x.Description !== undefined) out.Description = x.Description;
    if (x.KmsKeyId !== undefined) out.KmsKeyId = x.KmsKeyId;
    if (x.DeletedDate !== undefined) out.DeletedDate = x.DeletedDate;
    return out;
}

function call(s: SecretsState, req: Request): Response {
    const action = header(req, "x-amz-target").replace(/^secretsmanager\./, "");
    const b = req.json();
    const x = find(s, b.SecretId ?? "");
    const missing = () => error("ResourceNotFoundException", "Secrets Manager can't find the specified secret.");
    switch (action) {
        case "CreateSecret": {
            const old = s.secrets.get(b.Name);
            if (old) {
                if (b.ClientRequestToken && old.versions.has(b.ClientRequestToken)) {
                    return json(200, { ARN: old.ARN, Name: old.Name, VersionId: b.ClientRequestToken });
                }
                if (old.DeletedDate !== undefined) {
                    return error("InvalidRequestException", "You can't create this secret because a secret with this name is already scheduled for deletion.");
                }
                return error("ResourceExistsException", `The operation failed because the secret ${b.Name} already exists.`);
            }
            const version = b.ClientRequestToken ?? `v-${++s.next}`;
            const nx: FakeSecret = {
                ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${b.Name}-${String(++s.next).padStart(6, "a")}`,
                Name: b.Name,
                Description: b.Description,
                KmsKeyId: b.KmsKeyId,
                Tags: {},
                versions: new Map([[version, b.SecretString]]),
                current: version,
            };
            for (const t of b.Tags ?? []) nx.Tags[t.Key] = t.Value;
            s.secrets.set(nx.Name, nx);
            s.changes.push(`CreateSecret ${nx.Name}`);
            return json(200, { ARN: nx.ARN, Name: nx.Name, VersionId: version });
        }
        case "DescribeSecret":
            if (!x) return missing();
            return json(200, describe(x));
        case "GetSecretValue":
            if (!x) return missing();
            if (x.DeletedDate !== undefined) return error("InvalidRequestException", "secret is marked for deletion");
            return json(200, { ARN: x.ARN, Name: x.Name, VersionId: x.current, SecretString: x.versions.get(x.current) });
        case "PutSecretValue": {
            if (!x) return missing();
            if (x.DeletedDate !== undefined) return error("InvalidRequestException", "You can't perform this operation on the secret because it was marked for deletion.");
            const token = b.ClientRequestToken;
            if (token && x.versions.has(token)) {
                if (x.versions.get(token) !== b.SecretString) return error("ResourceExistsException", "A resource with the ID you requested already exists.");
                return json(200, { ARN: x.ARN, Name: x.Name, VersionId: token });
            }
            const version = token ?? `v-${++s.next}`;
            x.versions.set(version, b.SecretString);
            x.current = version;
            s.changes.push(`PutSecretValue ${x.Name}`);
            return json(200, { ARN: x.ARN, Name: x.Name, VersionId: version });
        }
        case "UpdateSecret":
            if (!x) return missing();
            if (b.Description !== undefined) x.Description = b.Description;
            if (b.KmsKeyId !== undefined) x.KmsKeyId = b.KmsKeyId;
            s.changes.push(`UpdateSecret ${x.Name}`);
            return json(200, { ARN: x.ARN, Name: x.Name });
        case "TagResource":
            if (!x) return missing();
            for (const t of b.Tags ?? []) x.Tags[t.Key] = t.Value;
            return json(200, {});
        case "UntagResource":
            if (!x) return missing();
            for (const k of b.TagKeys ?? []) delete x.Tags[k];
            return json(200, {});
        case "DeleteSecret": {
            if (!x) return missing();
            if (b.ForceDeleteWithoutRecovery && b.RecoveryWindowInDays !== undefined) {
                return error("InvalidParameterException", "You can't use ForceDeleteWithoutRecovery in conjunction with RecoveryWindowInDays.");
            }
            if (b.ForceDeleteWithoutRecovery) {
                s.secrets.delete(x.Name);
                s.changes.push(`DeleteSecret ${x.Name} now`);
                return json(200, { ARN: x.ARN, Name: x.Name, DeletionDate: 1 });
            }
            if (x.DeletedDate !== undefined) {
                return error("InvalidRequestException", "You can't perform this operation on the secret because it was already scheduled for deletion.");
            }
            const days = b.RecoveryWindowInDays ?? 30;
            if (days < 7 || days > 30) return error("InvalidParameterException", "RecoveryWindowInDays must be between 7 and 30.");
            x.DeletedDate = 1;
            s.changes.push(`DeleteSecret ${x.Name} in ${days} days`);
            return json(200, { ARN: x.ARN, Name: x.Name, DeletionDate: days });
        }
        case "RestoreSecret":
            if (!x) return missing();
            delete x.DeletedDate;
            s.changes.push(`RestoreSecret ${x.Name}`);
            return json(200, { ARN: x.ARN, Name: x.Name });
        default:
            return error("UnknownOperationException", `unknown operation ${action}`);
    }
}

/** The current value of a secret in the fake. */
export function currentValue(s: SecretsState, name: string): string | undefined {
    const x = s.secrets.get(name);
    return x ? x.versions.get(x.current) : undefined;
}

export const secretsmanager = fakeApi<SecretsState>(SECRETS, () => {
    const st: SecretsState = { secrets: new Map(), next: 0, changes: [] };
    return { state: st, routes: { "POST /": (req) => call(st, req) } };
});
