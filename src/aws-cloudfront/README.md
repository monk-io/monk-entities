# AWS CloudFront Entity for Monk Orchestrator

This directory contains a **production-ready** AWS CloudFront CDN entity implementation for the Monk orchestrator platform. The entity provides complete lifecycle management for CloudFront distributions including creation, updates, deletion, readiness checks, and comprehensive distribution management operations.

> **AWS credentials:** every instance needs `permissions: {cloud: [aws]}`, as in the examples here. Monk 4 gives an entity only the cloud access its own instance grants, so without it the entity fails at its first AWS call (the error says it "may not use cloud"). Deploying with monk-agent, also put a `PROVIDER aws` line in your MANIFEST.

## 🎯 Status: Production Ready ✅

- ✅ **Fully Functional**: All lifecycle operations and custom actions working
- ✅ **Tested**: offline tests, a recorded run against CloudFront, and an end-to-end SPA stack on a Monk cluster
- ✅ **Multiple Configurations**: Support for simple to complex distribution setups
- ✅ **AWS Compatible**: Successfully tested with AWS CloudFront API (IAM permissions required)
- ✅ **Production Features**: Multiple origins, cache behaviors, custom error pages, SSL certificates
- ✅ **Error Handling**: Robust AWS API error handling and reporting

## Architecture

The AWS CloudFront entity follows the established Monk entity pattern with three main components:

### Core Files

- **`base.ts`**: Contains the `AWSCloudFrontEntity` base class that provides common functionality for CloudFront operations
  - AWS API integration using the built-in `aws` module
  - Core CloudFront operations (create, delete, modify, describe distributions)
  - Distribution state management and array processing
  - Error handling and XML response parsing

- **`common.ts`**: Contains shared utilities and interfaces
  - Distribution configuration validation and normalization
  - Parameter building for AWS CloudFront API calls
  - Helper functions for distribution configuration
  - Validation utilities for domain names, origin IDs, and aliases

- **`origin-access-control.ts`**: The `aws-cloudfront/origin-access-control` entity (OAC), which lets a distribution read a private S3 bucket

- **`cloudfront-api.ts`**: Signed CloudFront API requests with errors `monkec/resilience` understands, XML helpers, invalidation batches

- **`distribution.ts`**: Main CloudFront distribution entity implementation
  - Extends `AWSCloudFrontEntity` base class
  - Implements lifecycle methods: create, start, stop, update, delete, checkReadiness
  - Provides custom actions for distribution management
  - Handles array processing from Monk's indexed field format
  - Supports complex distribution configurations

## Entity Usage

### Basic Distribution with S3 Origin

```yaml
namespace: my-app

my-website-cdn:
  defines: aws-cloudfront/cloud-front-distribution
  permissions:
    cloud: [aws]
  region: us-east-1
  comment: "CDN for my website"
  enabled: true
  default_root_object: "index.html"
  
  origins:
    - id: "s3-origin"
      domain_name: "my-website-bucket.s3.amazonaws.com"
      s3_origin_config:
        origin_access_identity: ""
  
  default_cache_behavior:
    target_origin_id: "s3-origin"
    viewer_protocol_policy: "redirect-to-https"
    allowed_methods: ["GET", "HEAD"]
    cached_methods: ["GET", "HEAD"]
    forward_cookies: "none"
    forward_query_string: false
    compress: true
    min_ttl: 0
    default_ttl: 86400
    max_ttl: 31536000

  price_class: "PriceClass_100"
  is_ipv6_enabled: true
  http_version: "http2"

  tags:
    Environment: "production"
    Project: "my-website"
```

### Advanced Distribution with Multiple Origins

```yaml
namespace: my-app

advanced-cdn:
  defines: aws-cloudfront/cloud-front-distribution
  permissions:
    cloud: [aws]
  region: us-east-1
  comment: "Advanced CDN with API and static content"
  enabled: true
  
  origins:
    - id: "api-origin"
      domain_name: "api.example.com"
      origin_path: "/v1"
      custom_origin_config:
        http_port: 80
        https_port: 443
        origin_protocol_policy: "https-only"
        origin_ssl_protocols: ["TLSv1.2"]
        origin_read_timeout: 30
        origin_keep_alive_timeout: 5
    
    - id: "static-origin"
      domain_name: "static.example.com"
      custom_origin_config:
        http_port: 80
        https_port: 443
        origin_protocol_policy: "redirect-to-https"
  
  default_cache_behavior:
    target_origin_id: "static-origin"
    viewer_protocol_policy: "redirect-to-https"
    allowed_methods: ["GET", "HEAD", "OPTIONS"]
    cached_methods: ["GET", "HEAD"]
    forward_cookies: "none"
    forward_query_string: false
    compress: true

  cache_behaviors:
    - path_pattern: "/api/*"
      target_origin_id: "api-origin"
      viewer_protocol_policy: "https-only"
      allowed_methods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods: ["GET", "HEAD"]
      forward_cookies: "all"
      forward_query_string: true
      forward_headers: ["Authorization", "Content-Type"]
      compress: false
      min_ttl: 0
      default_ttl: 0
      max_ttl: 0

  custom_error_responses:
    - error_code: 404
      response_page_path: "/error-pages/404.html"
      response_code: 404
      error_caching_min_ttl: 300

  aliases:
    - "cdn.example.com"

  viewer_certificate:
    acm_certificate_arn: "arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012"
    ssl_support_method: "sni-only"
    minimum_protocol_version: "TLSv1.2_2021"

  price_class: "PriceClass_All"
  is_ipv6_enabled: true
  http_version: "http2"

  logging:
    enabled: true
    bucket: "my-cloudfront-logs.s3.amazonaws.com"
    prefix: "access-logs/"
    include_cookies: false

  tags:
    Environment: "production"
    Project: "my-app"
    Team: "frontend"
```

### Private S3 Bucket with Origin Access Control (OAC)

Origin access control replaces the legacy origin access identity (OAI): the
bucket stays private, and CloudFront signs its requests to it with SigV4.
Three pieces work together:

1. `aws-cloudfront/origin-access-control` creates the OAC.
2. The distribution's S3 origin sets `origin_access_control_id` (CloudFront then
   gets an empty `S3OriginConfig.OriginAccessIdentity`, as it requires).
3. `aws-s3/bucket-policy` lets `cloudfront.amazonaws.com` read the bucket, for
   this distribution only (`AWS:SourceArn`). It is a separate entity because
   the policy names the distribution, which itself depends on the bucket.

```yaml
namespace: my-app

site-oac:
  defines: aws-cloudfront/origin-access-control
  permissions:
    cloud: [aws]
  name: my-site-bucket
  comment: "CloudFront access to my-site-bucket"

site-cdn:
  defines: aws-cloudfront/cloud-front-distribution
  permissions:
    cloud: [aws]
  region: us-east-1
  default_root_object: index.html
  origins:
    - id: site
      domain_name: my-site-bucket.s3.us-east-1.amazonaws.com
      origin_access_control_id: <- connection-target("oac") entity-state get-member("id")
  default_cache_behavior:
    target_origin_id: site
    viewer_protocol_policy: redirect-to-https
  custom_error_responses:   # SPA routing: S3 answers 403 for missing keys
    - { error_code: 403, response_page_path: /index.html, response_code: 200, error_caching_min_ttl: 0 }
    - { error_code: 404, response_page_path: /index.html, response_code: 200, error_caching_min_ttl: 0 }
  connections:
    oac:
      runnable: my-app/site-oac
      service: default
  depends:
    wait-for:
      runnables: [my-app/site-oac]
      timeout: 300

site-bucket-policy:
  defines: aws-s3/bucket-policy
  permissions:
    cloud: [aws]
  region: us-east-1
  bucket_name: my-site-bucket
  cloudfront_distribution_arn: <- connection-target("cdn") entity-state get-member("distribution_arn")
  connections:
    cdn:
      runnable: my-app/site-cdn
      service: default
  depends:
    wait-for:
      runnables: [my-app/site-cdn]
      timeout: 1800
```

The policy `aws-s3/bucket-policy` sets:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "AllowCloudFrontServicePrincipalReadOnly",
    "Effect": "Allow",
    "Principal": { "Service": "cloudfront.amazonaws.com" },
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::my-site-bucket/*",
    "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::123456789012:distribution/E2QWRUHEXAMPLE" } }
  }]
}
```

A legacy OAI (`s3_origin_config.origin_access_identity`) keeps working; an
origin can't set both. See `example.yaml` (`spa-stack`) for a whole stack with
a custom domain and `aws-s3/site-deployment` uploading the build.

#### origin-access-control fields

| Field | Default | Description |
|-------|---------|-------------|
| `name` | (required) | Name, unique in the account (1-64 characters). An OAC of this name that someone else made is refused, unless `adopt` is set |
| `comment` | `""` | Description kept with the OAC |
| `origin_type` | `s3` | `s3`, `mediastore`, `mediapackagev2` or `lambda` |
| `signing_behavior` | `always` | `always`, `never` or `no-override` |
| `signing_protocol` | `sigv4` | The only protocol CloudFront supports |
| `adopt` | `false` | Use an OAC of this name that someone else made, as it is: Monk never changes or deletes it |

State: `id` (for `origin_access_control_id`), `etag`, `existing`. Action: `get-info`.

### Custom Domain (aliases and certificate)

```yaml
  aliases:
    - app.example.com
  acm_certificate_arn: arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012
  ssl_support_method: sni-only          # default
  minimum_protocol_version: TLSv1.2_2021  # default
```

- The certificate must be an ACM certificate in **us-east-1**, whatever region
  the rest of the stack is in; others are refused before anything is sent.
- `aliases` need a certificate that covers them; without one they are refused.
- The top-level fields take precedence over `viewer_certificate`, which keeps
  working as before (`viewer_certificate.acm_certificate_arn` is now sent to
  CloudFront too).
- Point the domain's DNS (a CNAME, or a Route 53 alias) at `state.domain_name`.

## Custom Actions

The CloudFront entity provides several custom actions for distribution management:

### get-distribution-info

Displays comprehensive information about the CloudFront distribution.

```bash
monk do aws-cloudfront-test/test-basic-distribution/get-distribution-info
```

**Output:**
```json
{
  "distribution_id": "E1234567890ABC",
  "domain_name": "d123456789abcdef.cloudfront.net",
  "status": "Deployed",
  "arn": "arn:aws:cloudfront::123456789012:distribution/E1234567890ABC",
  "last_modified": "2024-01-15T10:30:00.000Z",
  "in_progress_invalidations": 0,
  "etag": "E1AB2CD3EF4GH5"
}
```

### get-distribution-config

Shows the complete distribution configuration.

```bash
monk do aws-cloudfront-test/test-basic-distribution/get-distribution-config
```

### wait-deployed

Waits until the distribution's status is `Deployed`. It checks every 30 seconds.
A new or changed distribution usually takes 5 to 15 minutes.

```bash
monk do aws-cloudfront-test/test-basic-distribution/wait-deployed timeout_minutes=30
```

**Parameters:**
- `timeout_minutes` (optional): how long to wait before the action fails (default: 25)

### invalidate (alias: create-invalidation)

Creates a cache invalidation (CreateInvalidation), e.g. after uploading a new
build. `aws-s3/site-deployment` does this by itself after each deployment.

```bash
# Invalidate all files
monk do aws-cloudfront-test/test-basic-distribution/invalidate

# Invalidate specific paths
monk do aws-cloudfront-test/test-basic-distribution/invalidate paths="/index.html,/css/*"
```

**Parameters:**
- `paths` (optional): comma-separated paths to invalidate (default: `/*`); a leading `/` is added when missing
- `caller_reference` (optional): unique reference for the invalidation; CloudFront answers a repeated one with the invalidation it already made

### list-invalidations

Lists all invalidations for the distribution.

```bash
monk do aws-cloudfront-test/test-basic-distribution/list-invalidations
```

## Security Features

### No Plain Text Credentials
The entity uses Monk's built-in AWS module which handles AWS credential management securely. No plain text AWS credentials are required in the entity definitions.

### SSL/TLS Support
- Support for custom SSL certificates via AWS Certificate Manager (ACM)
- Multiple protocol version options (TLSv1, TLSv1.1, TLSv1.2)
- SNI and VIP SSL support methods

### Access Control
- Origin access control (OAC) for private S3 buckets, and the legacy origin access identity
- Web ACL integration for AWS WAF
- Viewer protocol policies (HTTP, HTTPS, redirect)

## Required AWS IAM Permissions

The AWS user or role must have the following CloudFront permissions:

```json
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": [
                "cloudfront:CreateDistribution",
                "cloudfront:GetDistribution",
                "cloudfront:UpdateDistribution",
                "cloudfront:DeleteDistribution",
                "cloudfront:ListDistributions",
                "cloudfront:CreateInvalidation",
                "cloudfront:GetInvalidation",
                "cloudfront:ListInvalidations",
                "cloudfront:CreateOriginAccessControl",
                "cloudfront:GetOriginAccessControl",
                "cloudfront:GetOriginAccessControlConfig",
                "cloudfront:UpdateOriginAccessControl",
                "cloudfront:DeleteOriginAccessControl",
                "cloudfront:ListOriginAccessControls"
            ],
            "Resource": "*"
        }
    ]
}
```

## Resources that exist already

- **Distributions** have no name, so there is never someone else's
  distribution in the way: an entity only ever uses a distribution it made.
  It creates it with a CallerReference made from the entity's path
  (`monk-<hash>-<n>`, unless `caller_reference` is set) and the definition's
  `tags` plus a `monk.io/owner` tag naming the entity. When CloudFront
  refuses that CallerReference as used, the distribution that has it, if
  there still is one, is the entity's own, made by a create whose answer was
  lost, and is used rather than made twice; a reference left by a
  distribution deleted since is skipped for the next one. Tags are set when
  the distribution is created.
- **Origin access controls** have a name. One of the same name that someone
  else made is refused, unless the definition sets `adopt: true`; then it is
  used as it is (`existing: true`), and never changed or deleted. An OAC
  can't be tagged, so the entity tells its own from its state.

## Performance and Optimization

### Distribution Deployment Time
- **Creation**: 15-20 minutes for new distributions
- **Updates**: 10-15 minutes for configuration changes
- **Deletion**: 15-20 minutes (requires disabling first)

### Readiness Checks
- Automatically monitors distribution status
- Reports ready when status is "Deployed"
- Configurable check intervals and timeouts

### Global Edge Network
- Support for all CloudFront price classes
- IPv6 support
- HTTP/2 protocol support

## Testing

### Offline tests

`test/cloudfront.test.ts` runs the OAC and distribution entities against a fake
CloudFront API (`test/fake-cloudfront.ts`): OAC lifecycle and adoption, a
distribution with an OAC origin, custom domain and SPA error pages, updates,
the legacy OAI, validation, and invalidations.

```bash
monk entity test src/aws-cloudfront
monk entity test --explore src/aws-cloudfront   # with faults injected; see test/faults.snap
```

### End-to-end test

`test/spa.e2e.ts` runs `test/e2e/spa.yaml` on a Monk cluster: a single page
app served by CloudFront from a private S3 bucket, in one stack with aws-s3
entities (bucket, origin access control, distribution with SPA error pages,
bucket policy for the distribution, site deployment from a blob). A probe
fetches the site over https: `/` and a client route serve the build and the
bucket itself refuses. Then a new build is deployed and served. The stack
needs aws-s3, so run both packages, after storing the two builds as blobs:

```bash
monk blobs store --name monk-entities-test-spa-v1 src/aws-s3/test/e2e/spa-v1
monk blobs store --name monk-entities-test-spa-v2 src/aws-s3/test/e2e/spa-v2
monk entity test --e2e -v src/aws-s3 src/aws-cloudfront
```

A run takes about half an hour: distributions deploy, then are disabled and
deleted. `test/stack-template.yaml` is an example stack to run by hand; see
`test/README.md`.

## Deployment Considerations

### Distribution Management
- Distributions must be disabled before deletion
- Disabling requires deployment time (10-15 minutes)
- Use staging distributions for testing changes

### Cost Optimization
- Choose appropriate price class based on global requirements
- Monitor cache hit ratios for optimization opportunities
- Use appropriate TTL values for different content types

### Performance Tuning
- Configure cache behaviors for different content types
- Use compression for text-based content
- Implement custom error pages for better user experience

## Troubleshooting

### Common Issues

1. **Permission Errors**: Ensure AWS user has required CloudFront permissions
2. **Deployment Timeout**: CloudFront operations take 15-20 minutes
3. **SSL Certificate Issues**: Ensure ACM certificates are in us-east-1 region
4. **Origin Access**: Verify origin domains are accessible and configured correctly

### Debug Mode
Enable debug logging by examining entity logs:

```bash
monk logs aws-cloudfront-test/test-basic-distribution
```

## Examples

### Basic Examples
See the `example.yaml` file for comprehensive usage examples including:
- Basic S3 website distribution
- Advanced multi-origin setup
- Single Page Application (SPA) configuration
- Custom error handling and SSL setup

### Real-World Production Scenarios
See the `REAL_WORLD_USAGE.md` file for detailed production examples including:
- E-commerce website CDN with multiple origins
- Single Page Application with API integration
- Video streaming platform optimization
- API acceleration and global caching
- DevOps CI/CD integration patterns
- Blue-green deployment strategies
- Cost optimization techniques
- Security best practices

## Dependencies

- **Monk Platform**: Compatible with Monk orchestrator
- **AWS Account**: Valid AWS account with CloudFront access
- **IAM Permissions**: Required CloudFront API permissions
- **Network Access**: Internet connectivity for AWS API calls

## Support

For issues specific to this entity implementation:
1. Check AWS IAM permissions
2. Verify AWS region settings
3. Review entity logs for detailed error information
4. Ensure distribution configurations meet AWS CloudFront requirements

For general Monk platform support, refer to the Monk documentation.
