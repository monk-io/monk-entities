import { MonkEntity } from "monkec/base";
import { ensureOwned, retry, isRetryable, httpFailure, OWNER_TAG } from "monkec/resilience";
import aws from "cloud/aws";

export interface AWSEC2Definition {
	/** @description AWS region, e.g. us-east-1 */
	region: string;
}

export interface AWSEC2State {
	/** @description Someone else made the resource and the definition adopts it (adopt: true): Monk never changes or deletes it */
	existing?: boolean;
}

export interface EC2Response {
	statusCode?: number;
	body?: string;
}

/**
 * OWNER_TAG (monk.io/owner) says which Monk entity made a resource, so a
 * create whose response was lost finds what it made instead of making
 * another.
 */
export { OWNER_TAG };

/**
 * The AWS error code of an EC2 error, e.g. InvalidVpcID.NotFound; undefined
 * for anything else.
 */
export function ec2ErrorCode(err: unknown): string | undefined {
	if (typeof err !== "object" || err === null) return undefined;
	const code = (err as any).code;
	if (typeof code === "string") return code;
	const f = httpFailure(err);
	return f ? xmlValue(f.body || '', 'Code') : undefined;
}

/** Whether err says that what a request named does not exist (InvalidVpcID.NotFound and the like). */
export function isNotFound(err: unknown): boolean {
	return /\.NotFound$/.test(ec2ErrorCode(err) || '');
}

/** EC2 error codes that say a request was refused for now, not carried out. */
const THROTTLED = ['RequestLimitExceeded', 'Throttling', 'ThrottlingException', 'ServiceUnavailable', 'Unavailable'];

/**
 * Actions that are not safe to send again once they may have gone through:
 * each makes a new resource. Everything else this package sends reads,
 * sets, or, sent twice, fails in a way its caller takes as done
 * (InvalidPermission.Duplicate, RouteAlreadyExists, Resource.AlreadyAssociated,
 * a NotFound on delete).
 */
const MAKES_NEW = ['CreateVpc', 'CreateSubnet', 'CreateSecurityGroup', 'CreateInternetGateway', 'CreateRouteTable'];

/**
 * A map of strings, such as tags, as given: Monk keeps a definition's maps
 * as a tree, so a key with slashes (kubernetes.io/role/elb) comes back
 * nested, and is joined up again here.
 */
export function flatStrings(m: Record<string, any> | undefined, prefix = ''): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(m || {})) {
		const key = prefix ? `${prefix}/${k}` : k;
		if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
			const inner = flatStrings(v, key);
			for (const ik of Object.keys(inner)) out[ik] = inner[ik];
		} else if (v !== undefined && v !== null) {
			out[key] = String(v);
		}
	}
	return out;
}

export function unescapeXml(s: string): string {
	return s
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&');
}

/** The text of the first <tag> element in xml, unescaped, if any. */
export function xmlValue(xml: string, tag: string): string | undefined {
	const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
	return m ? unescapeXml(m[1]) : undefined;
}

/**
 * The contents of each <item> directly in the first <set> element of xml.
 * Items may hold item lists of their own (a security group rule's IP
 * ranges), so nesting is followed rather than stopping at the first </item>.
 */
export function xmlItems(xml: string, set: string): string[] {
	const open = xml.indexOf(`<${set}>`);
	if (open < 0) return [];
	const start = open + set.length + 2;
	const end = xml.indexOf(`</${set}>`, start);
	if (end < 0) return [];
	const inner = xml.slice(start, end);
	const items: string[] = [];
	const re = /<(\/?)item>/g;
	let depth = 0;
	let from = 0;
	let it: RegExpExecArray | null;
	while ((it = re.exec(inner)) !== null) {
		if (it[1] === '') {
			if (depth === 0) from = re.lastIndex;
			depth++;
		} else {
			depth--;
			if (depth < 0) break;
			if (depth === 0) items.push(inner.slice(from, it.index));
		}
	}
	return items;
}

/** Tags from a Describe answer's <tagSet>. */
export function xmlTags(xml: string): Record<string, string> {
	const tags: Record<string, string> = {};
	for (const item of xmlItems(xml, 'tagSet')) {
		const k = xmlValue(item, 'key');
		if (k !== undefined) tags[k] = xmlValue(item, 'value') || '';
	}
	return tags;
}

function failure(message: string, kind: string, status: number, url: string, body: string, headers: Record<string, string>, code?: string): Error {
	const err: any = new Error(message);
	err.kind = kind;
	err.status = status;
	err.method = "POST";
	err.url = url;
	err.body = body;
	err.headers = headers;
	if (code) err.code = code;
	return err;
}

/** A resource a Describe doesn't show yet. */
class NotVisibleYet extends Error {
	constructor(what: string) {
		super(`${what} is not visible yet`);
	}
}

export abstract class AWSEC2Entity<
	TDefinition extends AWSEC2Definition,
	TState extends AWSEC2State
> extends MonkEntity<TDefinition, TState> {

	protected region!: string;

	protected override before(): void {
		this.region = this.definition.region;
	}

	/**
	 * Makes an EC2 Query API request, retried when that is safe: always when
	 * EC2 refused it for now (throttled, unavailable), and also when it may
	 * have gone through unless it makes a new resource (see MAKES_NEW; those
	 * go through ensureCreated). Errors are thrown as an Error with the AWS
	 * error code (code) and how the request failed (status, kind), as
	 * monkec/resilience reads them.
	 */
	protected makeEC2Request(action: string, params: Record<string, any> = {}): EC2Response {
		const as = MAKES_NEW.indexOf(action) >= 0 ? "POST" : "PUT";
		return retry(() => this.ec2Call(action, params), {
			when: (e) => THROTTLED.indexOf(ec2ErrorCode(e) || '') >= 0 || isRetryable(e, as),
			what: `AWS EC2 ${action}`,
			budgetMs: 30000,
		});
	}

	/** One EC2 Query API request, not retried. */
	private ec2Call(action: string, params: Record<string, any>): EC2Response {
		const url = `https://ec2.${this.region}.amazonaws.com/`;

		const formParams: Record<string, string> = {
			'Action': action,
			'Version': '2016-11-15'
		};

		this.addParamsToFormData(formParams, params);

		const formBody = Object.entries(formParams)
			.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
			.join('&');

		let response: any;
		try {
			response = aws.post(url, {
				service: 'ec2',
				region: this.region,
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded'
				},
				body: formBody,
				timeout: 30,
			});
		} catch (e) {
			throw failure(`AWS EC2 ${action} failed: ${e instanceof Error ? e.message : String(e)}`, "transport", 0, url, "", {});
		}

		if (!response || !response.statusCode) {
			throw failure(`AWS EC2 ${action} failed: ${response?.error || 'no response'}`, "transport", 0, url, "", {});
		}
		const body: string = response.body || '';
		const headers: Record<string, string> = response.headers || {};
		if (response.statusCode >= 300) {
			const code = xmlValue(body, 'Code');
			const message = xmlValue(body, 'Message');
			let text = `AWS EC2 ${action} failed: ${response.statusCode}`;
			if (message) text += ` - ${message}`;
			if (code) text += ` (${code})`;
			throw failure(text, "status", response.statusCode, url, body, headers, code);
		}
		// A garbled answer must not read as an empty one.
		if (body.indexOf(`<${action}Response`) < 0) {
			throw failure(`AWS EC2 ${action} answered with something that is not its response`, "malformed", response.statusCode, url, body, headers);
		}

		return { statusCode: response.statusCode, body };
	}

	/**
	 * Adds params in the EC2 query form: a list is Name.1, Name.2, ...;
	 * an object in a list is Name.1.Field.
	 */
	protected addParamsToFormData(formParams: Record<string, string>, params: Record<string, any>, prefix = ''): void {
		for (const [key, value] of Object.entries(params)) {
			const paramKey = prefix ? `${prefix}.${key}` : key;
			if (value === null || value === undefined) {
				continue;
			}
			if (Array.isArray(value)) {
				value.forEach((item, index) => {
					if (typeof item === 'object') {
						this.addParamsToFormData(formParams, item, `${paramKey}.${index + 1}`);
					} else {
						formParams[`${paramKey}.${index + 1}`] = String(item);
					}
				});
			} else if (typeof value === 'object') {
				this.addParamsToFormData(formParams, value, paramKey);
			} else {
				formParams[paramKey] = String(value);
			}
		}
	}

	/** The tags a new resource gets: the definition's, and the owner tag. */
	protected ownTags(tags: Record<string, string> | undefined): Record<string, string> {
		const out = flatStrings(tags);
		out[OWNER_TAG] = this.path;
		return out;
	}

	/** TagSpecification params that tag a resource of type as it is created. */
	protected tagSpecification(resourceType: string, tags: Record<string, string>): Record<string, string> {
		const params: Record<string, string> = { 'TagSpecification.1.ResourceType': resourceType };
		let idx = 1;
		for (const [k, v] of Object.entries(tags)) {
			params[`TagSpecification.1.Tag.${idx}.Key`] = k;
			params[`TagSpecification.1.Tag.${idx}.Value`] = v;
			idx++;
		}
		return params;
	}

	/** Sets tags on a resource. */
	protected setTags(resourceId: string, tags: Record<string, string> | undefined): void {
		const flat = flatStrings(tags);
		if (Object.keys(flat).length === 0) return;
		const params: Record<string, string> = { 'ResourceId.1': resourceId };
		let idx = 1;
		for (const [k, v] of Object.entries(flat)) {
			params[`Tag.${idx}.Key`] = k;
			params[`Tag.${idx}.Value`] = v;
			idx++;
		}
		this.makeEC2Request('CreateTags', params);
	}

	/**
	 * The ID of the resource this entity made before, found by its owner tag
	 * with a Describe action: a create whose response was lost made it.
	 */
	protected findOwnId(describeAction: string, idElement: string): string | undefined {
		const resp = this.makeEC2Request(describeAction, this.ownerFilter());
		return xmlValue(resp.body || '', idElement);
	}

	/**
	 * The ID of the resource this entity made, made with make unless an
	 * earlier attempt made it already: it is found by its owner tag, before
	 * making it and again after a make whose answer was lost. Only what
	 * carries this entity's owner tag is ever found, so nothing found is
	 * someone else's.
	 */
	protected ensureOwn(what: string, describeAction: string, idElement: string, make: () => string): string {
		return ensureOwned<string>({
			find: () => this.findOwnId(describeAction, idElement),
			create: make,
			ownerOf: () => this.path,
			owner: this.path,
			what,
		}).resource;
	}

	/**
	 * read's answer, waiting up to about 30 seconds while it is null: EC2 is
	 * eventually consistent, so a resource just created can be missing from
	 * a Describe for a few seconds. Null if it stays missing.
	 */
	protected whenVisible<T>(what: string, read: () => T | null): T | null {
		try {
			return retry(() => {
				const found = read();
				if (found === null) throw new NotVisibleYet(what);
				return found;
			}, { when: (e) => e instanceof NotVisibleYet, attempts: 8, delayMs: 1000, maxDelayMs: 8000, budgetMs: 35000, what: `looking up ${what}` });
		} catch (err) {
			if (err instanceof NotVisibleYet) return null;
			throw err;
		}
	}

	/** Runs del, which counts as done if the resource is already gone (notFoundCode). */
	protected deleteIfExists(notFoundCode: string, del: () => void): void {
		try {
			del();
		} catch (err) {
			if (ec2ErrorCode(err) !== notFoundCode) throw err;
		}
	}

	/** Filter params that find resources this entity made, by its owner tag. */
	protected ownerFilter(): Record<string, string> {
		return { 'Filter.1.Name': `tag:${OWNER_TAG}`, 'Filter.1.Value.1': this.path };
	}
}
