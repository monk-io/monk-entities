# AWS Glue Schema Registry

Monk entities for AWS Glue Schema Registry: registries, the schemas in them,
and schema versions. Schema Registry keeps the schemas of data in streams and
ETL pipelines (Kafka/MSK, Kinesis, Glue jobs), and checks each new version
against the schema's compatibility mode.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## Entities

| Entity | Description |
|--------|-------------|
| `aws-glue-schema-registry/registry` | A schema registry |
| `aws-glue-schema-registry/schema` | A schema; its `schema_definition` is a version of it, and changing it registers a new one |
| `aws-glue-schema-registry/schema-version` | One more version of a schema, with metadata |

## Cost

AWS Glue Schema Registry is free: registries, schemas, versions and API calls
cost nothing, so these entities have no cost actions. (Serializers that use
the registry may cost something in the services they run in.)

## Authentication

All entities sign their calls with the Monk cluster's AWS credentials
(`monk cluster provider add -p aws`); they need `permissions: cloud: [aws]`.

Required IAM permissions:
- `glue:CreateRegistry`, `glue:GetRegistry`, `glue:UpdateRegistry`, `glue:DeleteRegistry`, `glue:ListRegistries`
- `glue:CreateSchema`, `glue:GetSchema`, `glue:UpdateSchema`, `glue:DeleteSchema`, `glue:ListSchemas`
- `glue:RegisterSchemaVersion`, `glue:GetSchemaVersion`, `glue:GetSchemaByDefinition`, `glue:ListSchemaVersions`, `glue:DeleteSchemaVersions`
- `glue:CheckSchemaVersionValidity`, `glue:GetSchemaVersionsDiff`
- `glue:PutSchemaVersionMetadata`, `glue:QuerySchemaVersionMetadata`, `glue:RemoveSchemaVersionMetadata`
- `glue:TagResource`, `glue:UntagResource`, `glue:GetTags`

## Behaviour

- **Adoption**: what an entity makes carries a `monk.io/owner` tag (on
  schema versions, a metadata value), so a create whose answer was lost is
  found as its own. A registry, schema or version that exists already
  without it is someone else's, and is refused unless the definition sets
  `adopt: true`; then it is used as it is (`state.existing` is true): its
  settings, tags and metadata are never changed, no versions are registered
  in an adopted schema, and it is not deleted with the entity.
- **Schema evolution**: changing a schema's `schema_definition` registers a
  new version (or reuses the version that holds it already). Glue checks it
  against the compatibility mode as it registers it; if it refuses it, the
  update fails with the reason and the failed version is removed.
- **Schema versions**: a `schema-version` whose definition a version
  someone else registered holds already (such as the schema's first version)
  is refused, unless it sets `adopt: true`; then it uses that version as it is
  and leaves it on delete. Changing its `schema_definition` registers the new version and
  removes the old one. Glue keeps the schema's compatibility checkpoint
  version until the schema is deleted.
- **Deletion**: deleting a registry deletes the schemas in it. Deletes wait
  until the registry or schema is gone.
- Names (`registry_name`, `schema_name`) and a schema's `data_format` cannot
  change once created.

## Usage Examples

### Create a Registry

```yaml
my-registry:
  defines: aws-glue-schema-registry/registry
  region: us-east-1
  registry_name: my-data-registry
  registry_description: Central registry for data pipeline schemas
  tags:
    environment: production
    team: data-engineering
  permissions:
    cloud: [aws]
  services:
    data:
      protocol: custom
```

### Create a Schema with AVRO Format

```yaml
user-events-schema:
  defines: aws-glue-schema-registry/schema
  depends:
    wait-for:
      runnables:
        - my-namespace/my-registry
  connections:
    registry:
      runnable: my-namespace/my-registry
      service: data
  permissions:
    cloud: [aws]
  services:
    data:
      protocol: custom
  region: us-east-1
  registry_name: <- connection-target("registry") entity-state get-member("registry_name")
  schema_name: user-events
  data_format: AVRO
  compatibility: BACKWARD
  schema_description: Schema for user event data
  schema_definition: '{"type":"record","name":"UserEvent","namespace":"com.example.events","fields":[{"name":"user_id","type":"string"},{"name":"event_type","type":"string"},{"name":"timestamp","type":"long"}]}'
  tags:
    domain: analytics
```

To evolve it, change `schema_definition` (for example, add a field with a
default) and run `monk update`: a new version is registered. A change that
breaks BACKWARD compatibility (a new field without a default) is refused.

### Create a Schema with JSON Format

```yaml
order-schema:
  defines: aws-glue-schema-registry/schema
  region: us-east-1
  registry_name: my-data-registry
  schema_name: orders
  data_format: JSON
  compatibility: FULL
  schema_definition: '{"$schema":"http://json-schema.org/draft-07/schema#","type":"object","properties":{"order_id":{"type":"string"},"customer_id":{"type":"string"},"total":{"type":"number"}},"required":["order_id","customer_id","total"]}'
  permissions:
    cloud: [aws]
```

### Register a New Schema Version

```yaml
user-events-v2:
  defines: aws-glue-schema-registry/schema-version
  depends:
    wait-for:
      runnables:
        - my-namespace/user-events-schema
  connections:
    schema:
      runnable: my-namespace/user-events-schema
      service: data
  permissions:
    cloud: [aws]
  region: us-east-1
  registry_name: <- connection-target("schema") entity-state get-member("registry_name")
  schema_name: <- connection-target("schema") entity-state get-member("schema_name")
  schema_definition: '{"type":"record","name":"UserEvent","namespace":"com.example.events","fields":[{"name":"user_id","type":"string"},{"name":"event_type","type":"string"},{"name":"timestamp","type":"long"},{"name":"session_id","type":["null","string"],"default":null}]}'
  version_metadata:
    author: data-team
    change: added-optional-session_id
```

## Configuration Reference

### Registry

| Property | Type | Required | Default | Description |
|----------|------|----------|---------|-------------|
| `region` | string | Yes | - | AWS region |
| `registry_name` | string | Yes | - | Registry name (1-255 letters, digits or `- _ $ # .`) |
| `registry_description` | string | No | - | Human-readable description |
| `tags` | map | No | - | Resource tags |
| `adopt` | bool | No | false | Use a registry of this name that someone else made, as it is: Monk never changes or deletes it. Without it, such a registry is refused |

### Schema

| Property | Type | Required | Default | Description |
|----------|------|----------|---------|-------------|
| `region` | string | Yes | - | AWS region |
| `registry_name` | string | Yes | - | Parent registry name |
| `schema_name` | string | Yes | - | Schema name (1-255 letters, digits or `- _ $ # .`) |
| `data_format` | string | No | `AVRO` | `AVRO`, `JSON`, or `PROTOBUF` |
| `compatibility` | string | No | `BACKWARD` | Compatibility mode |
| `schema_definition` | string | Yes | - | Schema definition; changing it registers a new version |
| `schema_description` | string | No | - | Human-readable description |
| `tags` | map | No | - | Resource tags |
| `adopt` | bool | No | false | Use a schema of this name that someone else made, as it is: Monk never changes or deletes it, nor registers versions in it. Without it, such a schema is refused |

**Compatibility Modes:**
- `NONE`: No compatibility checks
- `DISABLED`: Prevent new versions
- `BACKWARD`: New version can read data written with the previous version
- `BACKWARD_ALL`: New version can read data written with all previous versions
- `FORWARD`: Previous version can read data written with the new version
- `FORWARD_ALL`: All previous versions can read data written with the new version
- `FULL`: Both backward and forward compatible with the previous version
- `FULL_ALL`: Both backward and forward compatible with all versions

### Schema Version

| Property | Type | Required | Default | Description |
|----------|------|----------|---------|-------------|
| `region` | string | Yes | - | AWS region |
| `registry_name` | string | Yes | - | Parent registry name |
| `schema_name` | string | Yes | - | Parent schema name |
| `schema_definition` | string | Yes | - | Version schema definition |
| `version_metadata` | map | No | - | Up to 9 key-value pairs (keys up to 128, values up to 256 characters; no spaces, no dots in keys) |
| `adopt` | bool | No | false | Use a version holding this definition that someone else registered, as it is: Monk never changes or deletes it. Without it, such a version is refused |

`version_metadata` was called `metadata` before; Monk keeps `metadata` for a
runnable's own metadata, so it never reached the entity.

## Actions

### Registry Actions

| Action | Description | Parameters |
|--------|-------------|------------|
| `get-info` | Show the registry and its tags | - |
| `list-schemas` | List schemas in this registry | `max_results`, `next_token` |
| `list-registries` | List all registries in the region | `max_results`, `next_token` |

### Schema Actions

| Action | Description | Parameters |
|--------|-------------|------------|
| `get-info` | Show the schema, its latest version and tags | - |
| `register-version` | Register a version (fails if Glue refuses it) | `schema_definition` |
| `list-versions` | List the schema's versions | `max_results`, `next_token` |
| `get-version` | Show a version and its definition | `version_number` or `version_id` (default the latest) |
| `check-validity` | Check that a definition is valid for the data format (syntax only) | `schema_definition` |
| `get-diff` | Diff two versions | `first_version` (default 1), `second_version` (default the latest) |
| `get-definition` | Print a version's definition alone | `version_number` (default the latest) |

### Schema Version Actions

| Action | Description | Parameters |
|--------|-------------|------------|
| `get-info` | Show the version and its metadata | - |
| `get-definition` | Print the definition alone | - |
| `put-metadata` | Add a metadata value | `key`, `value` |
| `query-metadata` | Show metadata | `key` (optional) |
| `remove-metadata` | Remove a metadata key | `key`, `value` (optional: just that value) |
| `check-validity` | Show whether Glue accepted the version | - |

## State Fields

### Registry State

| Field | Description |
|-------|-------------|
| `registry_arn` | Full ARN of the registry |
| `registry_name` | Registry name |
| `status` | Current status (AVAILABLE, DELETING) |
| `created_time`, `updated_time` | Timestamps |
| `existing` | Someone else made the registry and the definition adopts it; it is never changed or deleted |

### Schema State

| Field | Description |
|-------|-------------|
| `schema_arn` | Full ARN of the schema |
| `schema_name` | Schema name |
| `registry_name`, `registry_arn` | Parent registry |
| `status` | Current status |
| `data_format` | Schema data format |
| `compatibility` | Compatibility mode |
| `latest_schema_version` | Latest version number |
| `schema_version_id` | UUID of the version holding `schema_definition` (the latest version for an adopted schema) |
| `schema_version_number` | Number of that version |
| `schema_version_status` | Status of that version |
| `existing` | Someone else made the schema and the definition adopts it; it is never changed or deleted |

### Schema Version State

| Field | Description |
|-------|-------------|
| `schema_version_id` | UUID of this version |
| `version_number` | Sequential version number |
| `status` | Current status (AVAILABLE, PENDING, FAILURE) |
| `schema_arn` | Parent schema ARN |
| `schema_name`, `registry_name` | Parent schema and registry |
| `data_format` | Schema data format |
| `existing` | Someone else registered the version and the definition adopts it; it is never changed or deleted |

## Testing

See [test/README.md](test/README.md).

## Related Documentation

- [AWS Glue Schema Registry Documentation](https://docs.aws.amazon.com/glue/latest/dg/schema-registry.html)
- [Schema Registry API Reference](https://docs.aws.amazon.com/glue/latest/dg/aws-glue-api-schema-registry-api.html)
- [AVRO Specification](https://avro.apache.org/docs/current/spec.html)
- [JSON Schema](https://json-schema.org/)
