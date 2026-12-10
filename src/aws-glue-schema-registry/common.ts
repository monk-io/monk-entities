/**
 * Common types and utilities for AWS Glue Schema Registry entities
 */

/**
 * Schema data format supported by Glue Schema Registry
 */
export type DataFormat = 'AVRO' | 'JSON' | 'PROTOBUF';

/**
 * Schema compatibility mode
 */
export type Compatibility = 
    | 'NONE'
    | 'DISABLED'
    | 'BACKWARD'
    | 'BACKWARD_ALL'
    | 'FORWARD'
    | 'FORWARD_ALL'
    | 'FULL'
    | 'FULL_ALL';

/**
 * Registry status values
 */
export type RegistryStatus = 'AVAILABLE' | 'DELETING';

/**
 * Schema status values
 */
export type SchemaStatus = 'AVAILABLE' | 'PENDING' | 'DELETING';

/**
 * Schema version status values
 */
export type SchemaVersionStatus = 'AVAILABLE' | 'PENDING' | 'FAILURE' | 'DELETING';

/**
 * Registry identifier - can be by ARN or name
 */
export interface RegistryId {
    /** @description Registry ARN */
    RegistryArn?: string;
    /** @description Registry name */
    RegistryName?: string;
}

/**
 * Schema identifier - can be by ARN or name
 */
export interface SchemaId {
    /** @description Schema ARN */
    SchemaArn?: string;
    /** @description Schema name */
    SchemaName?: string;
    /** @description Registry name containing the schema */
    RegistryName?: string;
}

/**
 * Schema version number identifier
 */
export interface SchemaVersionNumber {
    /** @description Latest version flag */
    LatestVersion?: boolean;
    /** @description Specific version number */
    VersionNumber?: number;
}

/**
 * Metadata key-value pair
 */
export interface MetadataKeyValue {
    /** @description Metadata key */
    MetadataKey: string;
    /** @description Metadata value */
    MetadataValue: string;
}

/**
 * Tag structure for AWS resources
 */
export interface Tag {
    Key: string;
    Value: string;
}

/** The names AWS accepts for registries and schemas: 1-255 of letters, digits and - _ $ # . */
const NAME = /^[a-zA-Z0-9\-_$#.]{1,255}$/;

/** Validate a registry name. */
export function validateRegistryName(name: string): boolean {
    return typeof name === "string" && NAME.test(name);
}

/** Validate a schema name. */
export function validateSchemaName(name: string): boolean {
    return typeof name === "string" && NAME.test(name);
}

/**
 * Why a schema version metadata pair is refused, or undefined if it looks
 * fine. AWS takes keys of 1-128 and values of 1-256 characters, without
 * spaces (it refuses some other punctuation too).
 */
export function metadataProblem(key: string, value: string): string | undefined {
    if (!key || key.length > 128 || /\s/.test(key)) {
        return `metadata key '${key}' must be 1-128 characters without spaces`;
    }
    if (!value || value.length > 256 || /\s/.test(value)) {
        return `metadata value '${value}' of key '${key}' must be 1-256 characters without spaces`;
    }
    return undefined;
}

/** At most this many metadata pairs per schema version, the owner marker included. */
export const MAX_METADATA = 10;

/** A whole-number action argument. */
export function intArg(value: string, name: string): number {
    const n = parseInt(String(value), 10);
    if (isNaN(n)) throw new Error(`${name} must be a number, got ${value}`);
    return n;
}

/** The compatibility modes Glue knows. */
export const COMPATIBILITY_MODES: Compatibility[] = [
    "NONE", "DISABLED", "BACKWARD", "BACKWARD_ALL", "FORWARD", "FORWARD_ALL", "FULL", "FULL_ALL",
];

/** The data formats Glue knows. */
export const DATA_FORMATS: DataFormat[] = ["AVRO", "JSON", "PROTOBUF"];
