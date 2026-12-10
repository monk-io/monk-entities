// XML and naming helpers for the AWS Route 53 entities.

/** The Route 53 API: a global service, signed for us-east-1. */
export const ROUTE53_API = "https://route53.amazonaws.com/2013-04-01";

/** XML namespace of Route 53 request bodies. */
export const ROUTE53_XMLNS = "https://route53.amazonaws.com/doc/2013-04-01/";

/** The text of the first <tag> element in xml, unescaped; undefined if there is none. */
export function xmlText(xml: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
    if (m) return unescapeXml(m[1]);
    if (new RegExp(`<${tag}(?:\\s[^>]*)?/>`).test(xml)) return "";
    return undefined;
}

/** The text of every <tag> element in xml, unescaped. */
export function xmlTexts(xml: string, tag: string): string[] {
    return xmlBlocks(xml, tag).map(unescapeXml);
}

/** The inner XML of every <tag> element in xml. */
export function xmlBlocks(xml: string, tag: string): string[] {
    const out: string[] = [];
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) out.push(m[1]);
    return out;
}

/** The inner XML of the first <tag> element in xml, or "". */
export function xmlBlock(xml: string, tag: string): string {
    return xmlBlocks(xml, tag)[0] ?? "";
}

export function escapeXml(unsafe: string): string {
    return String(unsafe).replace(/[<>&'"]/g, (c) => {
        switch (c) {
            case "<": return "&lt;";
            case ">": return "&gt;";
            case "&": return "&amp;";
            case "'": return "&apos;";
            default: return "&quot;";
        }
    });
}

export function unescapeXml(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
}

/** Whether domain is a valid DNS name (a leading "*." wildcard label is allowed). */
export function validateDomainName(domain: string): boolean {
    const domainRegex = /^(\*\.)?[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;
    return domainRegex.test(domain);
}

/** The domain with a trailing dot (Route 53 convention). */
export function ensureTrailingDot(domain: string): string {
    return domain.endsWith(".") ? domain : `${domain}.`;
}

/**
 * A DNS name as Route 53 lists it: lower case, with a trailing dot, and
 * octal escapes (\052 for *) decoded, so names compare equal however they
 * were written.
 */
export function normalizeName(name: string): string {
    const n = name.trim().toLowerCase().replace(/\\(\d{3})/g, (_m, o) => String.fromCharCode(parseInt(o, 8)));
    return ensureTrailingDot(n);
}

/** A zone ID without its /hostedzone/ prefix. */
export function stripZoneIdPrefix(zoneId: string): string {
    return zoneId.replace(/^\/hostedzone\//, "");
}

/** A change ID without its /change/ prefix. */
export function stripChangeIdPrefix(changeId: string): string {
    return changeId.replace(/^\/change\//, "");
}

/**
 * A TXT or SPF value as Route 53 wants it: in double quotes, split into
 * strings of at most 255 characters. Values already quoted are left as
 * they are.
 */
export function quoteTxt(value: string): string {
    if (value.startsWith('"')) return value;
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const parts: string[] = [];
    for (let i = 0; i < escaped.length || parts.length === 0; i += 255) parts.push(`"${escaped.slice(i, i + 255)}"`);
    return parts.join(" ");
}

/** A short, stable hash of s (FNV-1a, 64 bits as hex). */
export function shortHash(s: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/**
 * A map of tags as given: Monk keeps a definition's maps as a tree, so a
 * key with slashes comes back nested, and is joined up here.
 */
export function flatTags(m: Record<string, unknown> | undefined, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) {
        const key = prefix ? `${prefix}/${k}` : k;
        if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatTags(v as Record<string, unknown>, key));
        else if (v !== undefined && v !== null) out[key] = String(v);
    }
    return out;
}
