import { MonkEntity } from "monkec/base";
import aws from "cloud/aws";
import cli from "cli";
import { secretValue } from "monkec/digitalocean";

/** The secret spaces-keys writes the access key ID to, and the bucket reads it from, by default. */
export const DEFAULT_ACCESS_KEY_SECRET = "do-spaces-access-key";
/** The secret spaces-keys writes the secret key to, and the bucket reads it from, by default. */
export const DEFAULT_SECRET_KEY_SECRET = "do-spaces-secret-key";

/**
 * The error a failed S3 request throws, with the properties
 * monkec/resilience reads (status, kind: "transport" when no answer came),
 * so a create can tell a refusal from a failure that may have made the Space.
 */
function s3Failure(message: string, method: string, url: string, response: any): Error {
    const err: any = new Error(message);
    err.name = "HttpError";
    err.status = response?.statusCode || 0;
    err.kind = err.status ? "status" : "transport";
    err.method = method.toUpperCase();
    err.url = url;
    err.body = response?.body || "";
    err.headers = response?.headers || {};
    return err;
}

/** Escapes text for an XML element. */
function escapeXml(s: string): string {
    return s.replace(/[<>&'\"]/g, function (c) {
        switch (c) {
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '&': return '&amp;';
            case '\'': return '&apos;';
            case '"': return '&quot;';
            default: return c;
        }
    });
}

/** Whether a DELETE left the thing gone (404: it was gone already). */
function deletedOk(r: any): boolean {
    return r.statusCode === 204 || r.statusCode === 200 || r.statusCode === 404;
}

function unescapeXml(s: string): string {
    return s.replace(/&(lt|gt|amp|apos|quot);/g, (_m, e) =>
        ({ lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' } as Record<string, string>)[e]);
}
/** The XML of a bucket's lifecycle configuration, from the definition's rules. */
function buildLifecycleConfigXml(rules: any[]): string {
    const rulesXml = rules.map(rule => {
        let ruleXml = `<Rule>\n  <ID>${escapeXml(rule.id)}</ID>\n  <Status>${rule.status}</Status>`;
        if (rule.filter) {
            ruleXml += '\n  <Filter>';
            if (rule.filter.prefix && rule.filter.tags) {
                ruleXml += '\n    <And>';
                ruleXml += `\n      <Prefix>${escapeXml(rule.filter.prefix)}</Prefix>`;
                Object.entries(rule.filter.tags).forEach(([key, value]) => {
                    ruleXml += `\n      <Tag><Key>${escapeXml(key)}</Key><Value>${escapeXml(String(value))}</Value></Tag>`;
                });
                ruleXml += '\n    </And>';
            } else if (rule.filter.prefix) {
                ruleXml += `\n    <Prefix>${escapeXml(rule.filter.prefix)}</Prefix>`;
            } else if (rule.filter.tags) {
                Object.entries(rule.filter.tags).forEach(([key, value]) => {
                    ruleXml += `\n    <Tag><Key>${escapeXml(key)}</Key><Value>${escapeXml(String(value))}</Value></Tag>`;
                });
            }
            ruleXml += '\n  </Filter>';
        }
        if (rule.expiration) {
            ruleXml += '\n  <Expiration>';
            if (rule.expiration.days) {
                ruleXml += `\n    <Days>${rule.expiration.days}</Days>`;
            }
            if (rule.expiration.date) {
                ruleXml += `\n    <Date>${rule.expiration.date}</Date>`;
            }
            ruleXml += '\n  </Expiration>';
        }
        if (rule.transitions) {
            rule.transitions.forEach((transition: any) => {
                ruleXml += '\n  <Transition>';
                if (transition.days) {
                    ruleXml += `\n    <Days>${transition.days}</Days>`;
                }
                if (transition.date) {
                    ruleXml += `\n    <Date>${transition.date}</Date>`;
                }
                ruleXml += `\n    <StorageClass>${transition.storage_class}</StorageClass>`;
                ruleXml += '\n  </Transition>';
            });
        }
        ruleXml += '\n</Rule>';
        return ruleXml;
    }).join('');
    return `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n${rulesXml}\n</LifecycleConfiguration>`;
}

export interface DOSpacesS3DefinitionBase {
    /** @description DO Spaces region, e.g. nyc3, ams3, sfo3 */
    region: string;
    /** @description Secret name for Spaces access key (defaults to do-spaces-access-key) */
    access_key_secret_ref?: string;
    /** @description Secret name for Spaces secret key (defaults to do-spaces-secret-key) */
    secret_key_secret_ref?: string;
}

export interface DOSpacesS3StateBase {
    /** @description Redundant with created; kept so state written by older versions still loads */
    existing?: boolean;
    /** @description The Spaces endpoint host for the bucket's region, e.g. nyc3.digitaloceanspaces.com */
    endpoint?: string;
}

export abstract class DOSpacesS3Entity<
    D extends DOSpacesS3DefinitionBase,
    S extends DOSpacesS3StateBase
> extends MonkEntity<D, S> {
    protected region!: string;
    private keys?: { access: string; secret: string };

    protected override before(): void {
        this.region = this.definition.region;
        this.keys = undefined;
    }

    /**
     * The Spaces key, read from its secrets on the first request to Spaces:
     * a step that sends none (deleting a Space already gone, after its key
     * was deleted) needs no key.
     */
    private credentials(): { access: string; secret: string } {
        if (!this.keys) {
            const accessRef = this.definition.access_key_secret_ref || DEFAULT_ACCESS_KEY_SECRET;
            const secretRef = this.definition.secret_key_secret_ref || DEFAULT_SECRET_KEY_SECRET;
            this.keys = {
                access: secretValue(accessRef, "Spaces access key ID"),
                secret: secretValue(secretRef, "Spaces secret key"),
            };
        }
        return this.keys;
    }

    protected abstract getBucketName(): string;

    protected getBucketUrl(bucketName: string, path?: string): string {
        const basePath = path ? (path.startsWith('?') ? path : `/${path}`) : "";
        // Virtual-hosted style for most operations
        return `https://${bucketName}.${this.region}.digitaloceanspaces.com${basePath}`;
    }

    protected getServiceUrl(path?: string): string {
        const basePath = path ? (path.startsWith('?') ? path : `/${path}`) : "";
        // Path-style for create bucket on DO Spaces
        return `https://${this.region}.digitaloceanspaces.com${basePath}`;
    }

    protected getBucketLocation(bucketName: string): { LocationConstraint?: string } {
        const url = this.getBucketUrl(bucketName, "?location");
        const response = this.s3('get', url);
        if (response.statusCode !== 200) {
            throw new Error(`Failed to get bucket location: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        const match = response.body?.match(/<LocationConstraint>(.*?)<\/LocationConstraint>/);
        return { LocationConstraint: match ? match[1] : undefined };
    }

    protected headBucket(bucketName: string): any {
        const url = this.getBucketUrl(bucketName);
        const response = this.s3('head', url);
        if (response.statusCode !== 200 && response.statusCode !== 404) {
            throw s3Failure(`Failed to check bucket existence: ${response.statusCode} ${response.status}`, 'head', url, response);
        }
        return response;
    }

    protected bucketExists(bucketName: string): boolean {
        try {
            const response = this.headBucket(bucketName);
            return response.statusCode === 200;
        } catch (_e) {
            return false;
        }
    }

    protected createBucket(bucketName: string): any {
        // Use path-style for create on DO Spaces
        const url = this.getServiceUrl(`${encodeURIComponent(bucketName)}`);
        const response = this.s3('put', url, { region: "us-east-1" });
        if (response.statusCode !== 200 && response.statusCode !== 201) {
            throw s3Failure(`Failed to create Space: ${response.statusCode} ${response.status} - ${response.body || ''}`, 'put', url, response);
        }
        return response;
    }

    protected deleteBucket(bucketName: string): any {
        const url = this.getBucketUrl(bucketName);
        const response = this.s3('delete', url);
        if (response.statusCode === 409 && /BucketNotEmpty/.test(response.body || '')) {
            const err: any = new Error(`Space '${bucketName}' is not empty, so it can't be deleted. ` +
                `Set empty_on_delete: true to delete its objects with it, or run the empty-bucket action first.`);
            err.notEmpty = true;
            throw err;
        }
        if (!deletedOk(response)) {
            throw new Error(`Failed to delete Space: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    /**
     * Deletes everything in the bucket: every object version and delete
     * marker (a versioned bucket keeps those after its objects are deleted,
     * and they keep it from being deleted), then unfinished multipart uploads.
     */
    protected emptyAll(bucketName: string): { versions: number; uploads: number } {
        let versions = 0;
        for (let round = 0; round < 10000; round++) {
            const page = this.listObjectVersions(bucketName);
            if (page.length === 0) break;
            const deleted = this.deleteObjectVersions(bucketName, page);
            if (deleted === 0) {
                throw new Error(`Failed to empty Space '${bucketName}': none of ${page.length} objects could be deleted`);
            }
            versions += deleted;
        }
        return { versions, uploads: this.abortMultipartUploads(bucketName) };
    }

    /** The first page (up to 1000) of the bucket's object versions and delete markers. */
    protected listObjectVersions(bucketName: string): Array<{ key: string; versionId?: string }> {
        const response = this.listBucketObjects(this.getBucketUrl(bucketName, '?versions&max-keys=1000'));
        const items: Array<{ key: string; versionId?: string }> = [];
        const blocks = (response.body || '').match(/<(Version|DeleteMarker)>[\s\S]*?<\/\1>/g) || [];
        for (const block of blocks) {
            const key = /<Key>([\s\S]*?)<\/Key>/.exec(block);
            if (!key) continue;
            const version = /<VersionId>([\s\S]*?)<\/VersionId>/.exec(block);
            items.push({ key: unescapeXml(key[1]), versionId: version ? unescapeXml(version[1]) : undefined });
        }
        return items;
    }

    protected deleteObjectVersions(bucketName: string, items: Array<{ key: string; versionId?: string }>): number {
        const objects = items.map(i =>
            `<Object><Key>${escapeXml(i.key)}</Key>${i.versionId ? `<VersionId>${escapeXml(i.versionId)}</VersionId>` : ''}</Object>`
        ).join('');
        const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects}</Delete>`;
        const response = this.s3('post', this.getBucketUrl(bucketName, '?delete'), {
            headers: { 'Content-Type': 'application/xml' },
            body
        });
        if (response.statusCode === 200) {
            // A quiet DeleteObjects answers only the objects it could not delete.
            const failed = ((response.body || '').match(/<Error>/g) || []).length;
            return items.length - failed;
        }
        // Only a refusal of DeleteObjects itself (e.g. 400 for a missing
        // Content-MD5, 501) is worth a request per object. A transient
        // failure fails the delete, and the delete is retried.
        const status = response.statusCode || 0;
        if (status !== 501 && (status === 429 || status >= 500 || status < 400)) {
            throw new Error(`Failed to delete objects in Space '${bucketName}': ${status} ${response.status || ''}`);
        }
        let deleted = 0;
        for (const i of items) {
            const query = i.versionId ? `?versionId=${encodeURIComponent(i.versionId)}` : '';
            if (deletedOk(this.s3('delete', this.getBucketUrl(bucketName, `${this.encodeKey(i.key)}${query}`)))) deleted++;
        }
        return deleted;
    }

    /** Aborts the bucket's unfinished multipart uploads; returns how many. */
    protected abortMultipartUploads(bucketName: string): number {
        let aborted = 0;
        for (let round = 0; round < 1000; round++) {
            const response = this.listBucketObjects(this.getBucketUrl(bucketName, '?uploads'));
            const uploads = (response.body || '').match(/<Upload>[\s\S]*?<\/Upload>/g) || [];
            if (uploads.length === 0) break;
            let done = 0;
            for (const u of uploads) {
                const key = /<Key>([\s\S]*?)<\/Key>/.exec(u);
                const id = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(u);
                if (!key || !id) continue;
                const url = this.getBucketUrl(bucketName,
                    `${this.encodeKey(unescapeXml(key[1]))}?uploadId=${encodeURIComponent(unescapeXml(id[1]))}`);
                if (deletedOk(this.s3('delete', url))) done++;
            }
            if (done === 0) throw new Error(`Failed to abort multipart uploads in Space '${bucketName}'`);
            aborted += done;
        }
        return aborted;
    }

    /** A signed S3 request to Spaces; one that gets no answer throws a transport failure. */
    private s3(method: 'get' | 'put' | 'post' | 'delete' | 'head', url: string, extra: Record<string, unknown> = {}): any {
        const options = {
            service: 's3',
            region: this.region,
            access: this.credentials().access,
            secret: this.credentials().secret,
            ...extra,
        };
        try {
            if (method === 'head') return aws.do(url, { method: 'HEAD', ...options });
            return (aws as any)[method](url, options);
        } catch (e) {
            throw s3Failure(`Spaces ${method.toUpperCase()} failed: ${(e as Error)?.message ?? String(e)}`, method, url, undefined);
        }
    }

    /** An object key as a URL path, keeping its slashes. */
    private encodeKey(key: string): string {
        return key.split('/').map(encodeURIComponent).join('/');
    }

    protected setBucketVersioning(bucketName: string, enabled: boolean): any {
        const url = this.getBucketUrl(bucketName, "?versioning");
        const versioningConfig = `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <Status>${enabled ? 'Enabled' : 'Suspended'}</Status>\n</VersioningConfiguration>`;
        const response = this.s3('put', url, { headers: { 'Content-Type': 'application/xml' }, body: versioningConfig });
        if (response.statusCode !== 200) {
            throw new Error(`Failed to set versioning: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    protected setBucketCors(bucketName: string, corsRules: any[]): any {
        const url = this.getBucketUrl(bucketName, "?cors");
        const corsRulesXml = corsRules.map(rule => `\n  <CORSRule>\n    ${rule.allowed_methods.map((m: string) => `<AllowedMethod>${m}</AllowedMethod>`).join('')}\n    ${rule.allowed_origins.map((o: string) => `<AllowedOrigin>${o}</AllowedOrigin>`).join('')}\n    ${rule.allowed_headers ? rule.allowed_headers.map((h: string) => `<AllowedHeader>${h}</AllowedHeader>`).join('') : ''}\n    ${rule.expose_headers ? rule.expose_headers.map((h: string) => `<ExposeHeader>${h}</ExposeHeader>`).join('') : ''}\n    ${rule.max_age_seconds ? `<MaxAgeSeconds>${rule.max_age_seconds}</MaxAgeSeconds>` : ''}\n  </CORSRule>`).join('');
        const corsConfig = `<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${corsRulesXml}\n</CORSConfiguration>`;
        const response = this.s3('put', url, { headers: { 'Content-Type': 'application/xml' }, body: corsConfig });
        if (response.statusCode !== 200) {
            throw new Error(`Failed to set CORS: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    protected setBucketTags(bucketName: string, tags: Record<string, string>): any {
        const url = this.getBucketUrl(bucketName, "?tagging");
        const tagsXml = Object.entries(tags).map(([k, v]) => `\n    <Tag><Key>${k}</Key><Value>${v}</Value></Tag>`).join('');
        const taggingConfig = `<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <TagSet>${tagsXml}\n  </TagSet>\n</Tagging>`;
        const response = this.s3('put', url, { headers: { 'Content-Type': 'application/xml' }, body: taggingConfig });
        if (response.statusCode !== 200) {
            throw new Error(`Failed to set tags: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    protected setBucketLifecycle(bucketName: string, rules: any[]): any {
        const url = this.getBucketUrl(bucketName, "?lifecycle");
        const lifecycleConfig = buildLifecycleConfigXml(rules);
        const response = this.s3('put', url, { headers: { 'Content-Type': 'application/xml' }, body: lifecycleConfig });
        if (response.statusCode !== 200) {
            throw new Error(`Failed to set lifecycle: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    /**
     * DigitalOcean Spaces has no Public Access Block: public_read_access and
     * public_write_access do nothing. Says so when either asks for access.
     */
    protected warnPublicAccess(publicReadAccess: boolean, publicWriteAccess: boolean): void {
        if (!publicReadAccess && !publicWriteAccess) return;
        cli.output(`Warning: DigitalOcean Spaces has no Public Access Block, so public_read_access=${publicReadAccess} ` +
            `and public_write_access=${publicWriteAccess} are not applied; set an object's ACL to make it public`);
    }

    // Helpers the bucket's actions use
    protected listBucketObjects(url: string): any {
        const response = this.s3('get', url);
        if (response.statusCode !== 200) {
            throw new Error(`Failed to list bucket objects: ${response.statusCode} ${response.status} - ${response.body || ''}`);
        }
        return response;
    }

    protected generatePresignedUrlForObject(url: string, method: string, expires: number): any {
        try {
            const presignedResult = (aws as any).presign(url, {
                method,
                service: 's3',
                region: this.region,
                expire: expires,
                access: this.credentials().access,
                secret: this.credentials().secret
            });
            return presignedResult;
        } catch (error) {
            throw new Error(`Failed to generate presigned URL: ${(error as Error).message}`);
        }
    }

    protected parseObjectInfoFromResponse(xmlResponse: string): Array<{ key: string; size: string; lastModified: string }>{
        const objects: Array<{ key: string; size: string; lastModified: string }> = [];
        const contentMatches = xmlResponse.match(/<Contents>[\s\S]*?<\/Contents>/g);
        if (contentMatches) {
            for (const match of contentMatches) {
                const keyMatch = match.match(/<Key>([\s\S]*?)<\/Key>/);
                const sizeMatch = match.match(/<Size>(.*?)<\/Size>/);
                const lastModifiedMatch = match.match(/<LastModified>(.*?)<\/LastModified>/);
                if (keyMatch && sizeMatch && lastModifiedMatch) {
                    objects.push({ key: unescapeXml(keyMatch[1]), size: sizeMatch[1], lastModified: lastModifiedMatch[1] });
                }
            }
        }
        return objects;
    }
}


