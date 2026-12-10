// A fake IAM Query API (and the one STS call the package makes) for the
// aws-iam package's tests, answering in IAM's XML. Roles, managed
// policies with versions, users with access keys, and attachments between
// them. state.lag makes a new role, policy or user invisible to reads for
// that many requests after it is made, as IAM's eventual consistency can.
import { fakeApi, Request, Response } from "monk/test";

export const IAM = "https://iam.amazonaws.com";
export const STS = "https://sts.amazonaws.com";
export const ACCOUNT = "123456789012";

export interface FakeRole {
    name: string;
    arn: string;
    id: string;
    path: string;
    description?: string;
    maxSession: number;
    trust: string;
    tags: Record<string, string>;
    attached: string[];
    inline: Map<string, string>;
    hiddenFor: number;
}

export interface FakeVersion {
    id: string;
    doc: string;
    isDefault: boolean;
    created: string;
}

export interface FakePolicy {
    name: string;
    arn: string;
    id: string;
    path: string;
    description?: string;
    tags: Record<string, string>;
    versions: FakeVersion[];
    nextVersion: number;
    hiddenFor: number;
}

export interface FakeKey {
    id: string;
    secret: string;
    status: string;
    created: string;
}

export interface FakeUser {
    name: string;
    arn: string;
    id: string;
    path: string;
    boundary?: string;
    tags: Record<string, string>;
    attached: string[];
    inline: Map<string, string>;
    keys: FakeKey[];
    groups: string[];
    loginProfile: boolean;
    hiddenFor: number;
}

export interface IAMState {
    roles: Map<string, FakeRole>;
    policies: Map<string, FakePolicy>; // by ARN
    users: Map<string, FakeUser>;
    next: number;
    /** Reads that miss a resource made this many requests ago. */
    lag: number;
    /** The calls that changed something, in order: "CreateRole app", ... */
    changes: string[];
}

/** The form body of a Query API request. */
export function form(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of (req.body ?? "").split("&")) {
        if (!pair) continue;
        const at = pair.indexOf("=");
        const k = decodeURIComponent((at < 0 ? pair : pair.slice(0, at)).replace(/\+/g, " "));
        out[k] = at < 0 ? "" : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    }
    return out;
}

function esc(s: string | number | undefined): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function ok(action: string, inner: string): Response {
    return {
        status: 200,
        headers: { "Content-Type": "text/xml" },
        body: `<${action}Response xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><${action}Result>${inner}</${action}Result><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></${action}Response>`,
    };
}

function fail(code: string, message: string, status: number): Response {
    return {
        status,
        headers: { "Content-Type": "text/xml" },
        body: `<ErrorResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${esc(message)}</Message></Error><RequestId>r-1</RequestId></ErrorResponse>`,
    };
}

const missing = (what: string) => fail("NoSuchEntity", `The ${what} cannot be found.`, 404);
const conflict = (message: string) => fail("DeleteConflict", message, 409);
const DATE = "2026-01-01T00:00:00Z";

function tagsOf(p: Record<string, string>): Record<string, string> {
    const tags: Record<string, string> = {};
    for (let i = 1; p[`Tags.member.${i}.Key`] !== undefined; i++) tags[p[`Tags.member.${i}.Key`]] = p[`Tags.member.${i}.Value`] ?? "";
    return tags;
}

function listOf(p: Record<string, string>, name: string): string[] {
    const out: string[] = [];
    for (let i = 1; p[`${name}.member.${i}`] !== undefined; i++) out.push(p[`${name}.member.${i}`]);
    return out;
}

function tagsXml(tags: Record<string, string>): string {
    return `<Tags>${Object.entries(tags).map(([k, v]) => `<member><Key>${esc(k)}</Key><Value>${esc(v)}</Value></member>`).join("")}</Tags>`;
}

function members(items: string[]): string {
    return items.map((x) => `<member>${x}</member>`).join("");
}

function roleXml(r: FakeRole): string {
    return `<Role><Path>${esc(r.path)}</Path><Arn>${esc(r.arn)}</Arn><RoleName>${esc(r.name)}</RoleName><AssumeRolePolicyDocument>${esc(encodeURIComponent(r.trust))}</AssumeRolePolicyDocument>${r.description !== undefined ? `<Description>${esc(r.description)}</Description>` : ""}<MaxSessionDuration>${r.maxSession}</MaxSessionDuration><CreateDate>${DATE}</CreateDate><RoleId>${r.id}</RoleId>${tagsXml(r.tags)}</Role>`;
}

function policyXml(s: IAMState, p: FakePolicy): string {
    const def = p.versions.find((v) => v.isDefault);
    return `<Policy><PolicyName>${esc(p.name)}</PolicyName><DefaultVersionId>${def?.id ?? ""}</DefaultVersionId><PolicyId>${p.id}</PolicyId><Path>${esc(p.path)}</Path><Arn>${esc(p.arn)}</Arn><AttachmentCount>${attachments(s, p.arn)}</AttachmentCount>${p.description !== undefined ? `<Description>${esc(p.description)}</Description>` : ""}<IsAttachable>true</IsAttachable><CreateDate>${DATE}</CreateDate><UpdateDate>${def?.created ?? DATE}</UpdateDate>${tagsXml(p.tags)}</Policy>`;
}

function userXml(u: FakeUser): string {
    return `<User><Path>${esc(u.path)}</Path><UserName>${esc(u.name)}</UserName><Arn>${esc(u.arn)}</Arn><UserId>${u.id}</UserId><CreateDate>${DATE}</CreateDate>${u.boundary ? `<PermissionsBoundary><PermissionsBoundaryType>Policy</PermissionsBoundaryType><PermissionsBoundaryArn>${esc(u.boundary)}</PermissionsBoundaryArn></PermissionsBoundary>` : ""}${tagsXml(u.tags)}</User>`;
}

function attachments(s: IAMState, arn: string): number {
    let n = 0;
    for (const r of s.roles.values()) if (r.attached.indexOf(arn) >= 0) n++;
    for (const u of s.users.values()) if (u.attached.indexOf(arn) >= 0) n++;
    return n;
}

function attachable(s: IAMState, arn: string): boolean {
    if (arn.startsWith("arn:aws:iam::aws:policy/")) return true;
    const p = s.policies.get(arn);
    return !!p && p.hiddenFor <= 0;
}

function seen<T extends { hiddenFor: number }>(x: T | undefined): T | undefined {
    // not visible yet: made less than state.lag requests ago
    if (!x) return undefined;
    if (x.hiddenFor > 0) return undefined;
    return x;
}

function nextId(s: IAMState, prefix: string): string {
    s.next++;
    return `${prefix}${String(s.next).padStart(17, "0")}`;
}

function normPath(p: string | undefined): string {
    return p || "/";
}

function handle(s: IAMState, req: Request): Response {
    const p = form(req);
    const action = p.Action;
    // Everything made a while ago becomes visible.
    for (const x of [...s.roles.values(), ...s.policies.values(), ...s.users.values()]) if (x.hiddenFor > 0) x.hiddenFor--;
    const change = (what: string) => s.changes.push(`${action} ${what}`);
    switch (action) {
        // ---- roles
        case "CreateRole": {
            if (s.roles.has(p.RoleName)) return fail("EntityAlreadyExists", `Role with name ${p.RoleName} already exists.`, 409);
            try {
                JSON.parse(p.AssumeRolePolicyDocument);
            } catch (_e) {
                return fail("MalformedPolicyDocument", "This policy contains invalid Json", 400);
            }
            const path = normPath(p.Path);
            const r: FakeRole = {
                name: p.RoleName, arn: `arn:aws:iam::${ACCOUNT}:role${path}${p.RoleName}`, id: nextId(s, "AROA"), path,
                description: p.Description, maxSession: Number(p.MaxSessionDuration ?? 3600), trust: p.AssumeRolePolicyDocument,
                tags: tagsOf(p), attached: [], inline: new Map(), hiddenFor: s.lag,
            };
            s.roles.set(r.name, r);
            change(r.name);
            return ok(action, roleXml(r));
        }
        case "GetRole": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            return r ? ok(action, roleXml(r)) : missing(`role with name ${p.RoleName}`);
        }
        case "UpdateAssumeRolePolicy": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            r.trust = p.PolicyDocument;
            change(r.name);
            return ok(action, "");
        }
        case "UpdateRole": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            if (p.Description !== undefined) r.description = p.Description;
            if (p.MaxSessionDuration !== undefined) r.maxSession = Number(p.MaxSessionDuration);
            change(r.name);
            return ok(action, "");
        }
        case "ListRoleTags": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            return r ? ok(action, `${tagsXml(r.tags)}<IsTruncated>false</IsTruncated>`) : missing("role");
        }
        case "TagRole":
        case "UntagRole": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            if (action === "TagRole") Object.assign(r.tags, tagsOf(p));
            else for (const k of listOf(p, "TagKeys")) delete r.tags[k];
            change(r.name);
            return ok(action, "");
        }
        case "AttachRolePolicy": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            if (!attachable(s, p.PolicyArn)) return missing(`policy ${p.PolicyArn}`);
            if (r.attached.indexOf(p.PolicyArn) < 0) r.attached.push(p.PolicyArn);
            change(`${r.name} ${p.PolicyArn}`);
            return ok(action, "");
        }
        case "DetachRolePolicy": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("policy attachment");
            if (r.attached.indexOf(p.PolicyArn) < 0) return missing("policy attachment");
            r.attached = r.attached.filter((a) => a !== p.PolicyArn);
            change(`${r.name} ${p.PolicyArn}`);
            return ok(action, "");
        }
        case "ListAttachedRolePolicies": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            return ok(action, `<AttachedPolicies>${members(r.attached.map((a) => `<PolicyArn>${esc(a)}</PolicyArn><PolicyName>${esc(a.split("/").pop())}</PolicyName>`))}</AttachedPolicies><IsTruncated>false</IsTruncated>`);
        }
        case "ListRolePolicies": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("role");
            return ok(action, `<PolicyNames>${members([...r.inline.keys()].map(esc))}</PolicyNames><IsTruncated>false</IsTruncated>`);
        }
        case "DeleteRolePolicy": {
            const r: FakeRole | undefined = seen(s.roles.get(p.RoleName));
            if (!r) return missing("inline policy");
            if (!r.inline.has(p.PolicyName)) return missing("inline policy");
            r.inline.delete(p.PolicyName);
            change(`${r.name} ${p.PolicyName}`);
            return ok(action, "");
        }
        case "DeleteRole": {
            const r = s.roles.get(p.RoleName);
            if (!r) return missing("role");
            if (r.attached.length > 0 || r.inline.size > 0) return conflict("Cannot delete entity, must detach all policies first.");
            s.roles.delete(r.name);
            change(r.name);
            return ok(action, "");
        }
        // ---- managed policies
        case "CreatePolicy": {
            const path = normPath(p.Path);
            const arn = `arn:aws:iam::${ACCOUNT}:policy${path}${p.PolicyName}`;
            if (s.policies.has(arn)) return fail("EntityAlreadyExists", `A policy called ${p.PolicyName} already exists.`, 409);
            try {
                JSON.parse(p.PolicyDocument);
            } catch (_e) {
                return fail("MalformedPolicyDocument", "This policy contains invalid Json", 400);
            }
            const pol: FakePolicy = {
                name: p.PolicyName, arn, id: nextId(s, "ANPA"), path, description: p.Description, tags: tagsOf(p),
                versions: [{ id: "v1", doc: p.PolicyDocument, isDefault: true, created: DATE }], nextVersion: 2, hiddenFor: s.lag,
            };
            s.policies.set(arn, pol);
            change(p.PolicyName);
            return ok(action, policyXml(s, pol));
        }
        case "GetPolicy": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            return pol ? ok(action, policyXml(s, pol)) : missing(`policy ${p.PolicyArn}`);
        }
        case "ListPolicyTags": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            return pol ? ok(action, `${tagsXml(pol.tags)}<IsTruncated>false</IsTruncated>`) : missing("policy");
        }
        case "TagPolicy":
        case "UntagPolicy": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            if (!pol) return missing("policy");
            if (action === "TagPolicy") Object.assign(pol.tags, tagsOf(p));
            else for (const k of listOf(p, "TagKeys")) delete pol.tags[k];
            change(pol.name);
            return ok(action, "");
        }
        case "GetPolicyVersion": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            const v = pol?.versions.find((x) => x.id === p.VersionId);
            if (!v) return missing("policy version");
            return ok(action, `<PolicyVersion><Document>${esc(encodeURIComponent(v.doc))}</Document><VersionId>${v.id}</VersionId><IsDefaultVersion>${v.isDefault}</IsDefaultVersion><CreateDate>${v.created}</CreateDate></PolicyVersion>`);
        }
        case "ListPolicyVersions": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            if (!pol) return missing("policy");
            return ok(action, `<Versions>${members(pol.versions.map((v) => `<VersionId>${v.id}</VersionId><IsDefaultVersion>${v.isDefault}</IsDefaultVersion><CreateDate>${v.created}</CreateDate>`))}</Versions><IsTruncated>false</IsTruncated>`);
        }
        case "CreatePolicyVersion": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            if (!pol) return missing("policy");
            if (pol.versions.length >= 5) return fail("LimitExceeded", "A managed policy can have up to 5 versions.", 409);
            const v: FakeVersion = { id: `v${pol.nextVersion++}`, doc: p.PolicyDocument, isDefault: false, created: `2026-01-01T00:00:${String(pol.nextVersion).padStart(2, "0")}Z` };
            if (p.SetAsDefault === "true") for (const x of pol.versions) x.isDefault = false;
            v.isDefault = p.SetAsDefault === "true";
            pol.versions.push(v);
            change(pol.name);
            return ok(action, `<PolicyVersion><VersionId>${v.id}</VersionId><IsDefaultVersion>${v.isDefault}</IsDefaultVersion><CreateDate>${v.created}</CreateDate></PolicyVersion>`);
        }
        case "DeletePolicyVersion": {
            const pol: FakePolicy | undefined = seen(s.policies.get(p.PolicyArn));
            const v = pol?.versions.find((x) => x.id === p.VersionId);
            if (!pol) return missing("policy version");
            if (!v) return missing("policy version");
            if (v.isDefault) return conflict("Cannot delete the default version of a policy.");
            pol.versions = pol.versions.filter((x) => x !== v);
            change(`${pol.name} ${v.id}`);
            return ok(action, "");
        }
        case "ListEntitiesForPolicy": {
            const roles = [...s.roles.values()].filter((r) => r.attached.indexOf(p.PolicyArn) >= 0);
            const users = [...s.users.values()].filter((u) => u.attached.indexOf(p.PolicyArn) >= 0);
            return ok(action, `<PolicyRoles>${members(roles.map((r) => `<RoleName>${esc(r.name)}</RoleName><RoleId>${r.id}</RoleId>`))}</PolicyRoles><PolicyGroups/><PolicyUsers>${members(users.map((u) => `<UserName>${esc(u.name)}</UserName><UserId>${u.id}</UserId>`))}</PolicyUsers><IsTruncated>false</IsTruncated>`);
        }
        case "DeletePolicy": {
            const pol = s.policies.get(p.PolicyArn);
            if (!pol) return missing("policy");
            if (attachments(s, pol.arn) > 0) return conflict("Cannot delete a policy attached to entities.");
            if (pol.versions.length > 1) return conflict("This policy has more than one version. Before you delete a policy, you must delete the policy's versions.");
            s.policies.delete(pol.arn);
            change(pol.name);
            return ok(action, "");
        }
        // ---- users
        case "CreateUser": {
            if (s.users.has(p.UserName)) return fail("EntityAlreadyExists", `User with name ${p.UserName} already exists.`, 409);
            const path = normPath(p.Path);
            const u: FakeUser = {
                name: p.UserName, arn: `arn:aws:iam::${ACCOUNT}:user${path}${p.UserName}`, id: nextId(s, "AIDA"), path, boundary: p.PermissionsBoundary,
                tags: tagsOf(p), attached: [], inline: new Map(), keys: [], groups: [], loginProfile: false, hiddenFor: s.lag,
            };
            s.users.set(u.name, u);
            change(u.name);
            return ok(action, userXml(u));
        }
        case "GetUser": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            return u ? ok(action, userXml(u)) : missing(`user with name ${p.UserName}`);
        }
        case "ListUserTags": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            return u ? ok(action, `${tagsXml(u.tags)}<IsTruncated>false</IsTruncated>`) : missing("user");
        }
        case "TagUser":
        case "UntagUser": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            if (action === "TagUser") Object.assign(u.tags, tagsOf(p));
            else for (const k of listOf(p, "TagKeys")) delete u.tags[k];
            change(u.name);
            return ok(action, "");
        }
        case "AttachUserPolicy": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            if (!attachable(s, p.PolicyArn)) return missing(`policy ${p.PolicyArn}`);
            if (u.attached.indexOf(p.PolicyArn) < 0) u.attached.push(p.PolicyArn);
            change(`${u.name} ${p.PolicyArn}`);
            return ok(action, "");
        }
        case "DetachUserPolicy": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("policy attachment");
            if (u.attached.indexOf(p.PolicyArn) < 0) return missing("policy attachment");
            u.attached = u.attached.filter((a) => a !== p.PolicyArn);
            change(`${u.name} ${p.PolicyArn}`);
            return ok(action, "");
        }
        case "ListAttachedUserPolicies": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            return ok(action, `<AttachedPolicies>${members(u.attached.map((a) => `<PolicyArn>${esc(a)}</PolicyArn><PolicyName>${esc(a.split("/").pop())}</PolicyName>`))}</AttachedPolicies><IsTruncated>false</IsTruncated>`);
        }
        case "ListUserPolicies": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            return ok(action, `<PolicyNames>${members([...u.inline.keys()].map(esc))}</PolicyNames><IsTruncated>false</IsTruncated>`);
        }
        case "DeleteUserPolicy": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("inline policy");
            if (!u.inline.has(p.PolicyName)) return missing("inline policy");
            u.inline.delete(p.PolicyName);
            change(`${u.name} ${p.PolicyName}`);
            return ok(action, "");
        }
        case "ListGroupsForUser": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            return ok(action, `<Groups>${members(u.groups.map((g) => `<GroupName>${esc(g)}</GroupName>`))}</Groups><IsTruncated>false</IsTruncated>`);
        }
        case "RemoveUserFromGroup": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("group");
            if (u.groups.indexOf(p.GroupName) < 0) return missing("group");
            u.groups = u.groups.filter((g) => g !== p.GroupName);
            change(`${u.name} ${p.GroupName}`);
            return ok(action, "");
        }
        case "DeleteLoginProfile": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u || !u.loginProfile) return missing("login profile");
            u.loginProfile = false;
            change(u.name);
            return ok(action, "");
        }
        case "CreateAccessKey": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            if (u.keys.length >= 2) return fail("LimitExceeded", "Cannot exceed quota for AccessKeysPerUser: 2", 409);
            s.next++;
            const k: FakeKey = { id: `AKIAFAKE${String(s.next).padStart(12, "0")}`, secret: `fake-secret-key-${s.next}-abcdefghijklmnop`, status: "Active", created: DATE };
            u.keys.push(k);
            change(u.name);
            return ok(action, `<AccessKey><UserName>${esc(u.name)}</UserName><AccessKeyId>${k.id}</AccessKeyId><Status>Active</Status><SecretAccessKey>${k.secret}</SecretAccessKey><CreateDate>${k.created}</CreateDate></AccessKey>`);
        }
        case "ListAccessKeys": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            if (!u) return missing("user");
            return ok(action, `<AccessKeyMetadata>${members(u.keys.map((k) => `<UserName>${esc(u.name)}</UserName><AccessKeyId>${k.id}</AccessKeyId><Status>${k.status}</Status><CreateDate>${k.created}</CreateDate>`))}</AccessKeyMetadata><IsTruncated>false</IsTruncated>`);
        }
        case "DeleteAccessKey": {
            const u: FakeUser | undefined = seen(s.users.get(p.UserName));
            const k = u?.keys.find((x) => x.id === p.AccessKeyId);
            if (!u) return missing(`access key ${p.AccessKeyId}`);
            if (!k) return missing(`access key ${p.AccessKeyId}`);
            u.keys = u.keys.filter((x) => x !== k);
            change(`${u.name} ${k.id}`);
            return ok(action, "");
        }
        case "DeleteUser": {
            const u = s.users.get(p.UserName);
            if (!u) return missing("user");
            if (u.keys.length > 0 || u.attached.length > 0 || u.inline.size > 0 || u.groups.length > 0 || u.loginProfile) {
                return conflict("Cannot delete entity, must delete access keys, policies, group memberships and login profile first.");
            }
            s.users.delete(u.name);
            change(u.name);
            return ok(action, "");
        }
    }
    return fail("InvalidAction", `Could not find operation ${action}`, 400);
}

export const iam = fakeApi<IAMState>(IAM, () => {
    const st: IAMState = { roles: new Map(), policies: new Map(), users: new Map(), next: 0, lag: 0, changes: [] };
    return { state: st, routes: { "POST /": (req) => handle(st, req) } };
});

export const sts = fakeApi<Record<string, never>>(STS, () => ({
    state: {},
    routes: {
        "POST /": () => ({
            status: 200,
            headers: { "Content-Type": "text/xml" },
            body: `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/monk</Arn><UserId>AIDAEXAMPLE</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
        }),
    },
}));
