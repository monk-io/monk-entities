# aws-cloudfront tests

| File | What it is |
|------|------------|
| `cloudfront.test.ts` | Offline tests against a fake CloudFront (`fake-cloudfront.ts`): OACs, distributions with OAC origins, custom domains, SPA error pages, updates, invalidations |
| `recorded.test.ts` | A recorded run against real CloudFront (`recordings/`), plus failure cases built on it |
| `faults.snap` | What fault exploration found, accepted |
| `spa.e2e.ts`, `e2e/spa.yaml` | End-to-end on a Monk cluster: a single page app served by CloudFront from a private bucket, in one stack with aws-s3, then a new build |
| `stack-template.yaml` | An example stack to load and run by hand |

## Offline

```bash
monk entity check src/aws-cloudfront
monk entity test src/aws-cloudfront
monk entity test --explore src/aws-cloudfront          # with faults injected
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... monk entity test --record src/aws-cloudfront   # record a new real run
```

## End to end

On a cluster with the AWS provider set up. The stack uses aws-s3 entities,
which this package doesn't import, so run both packages: aws-s3 is loaded (and
its own end-to-end test run) first. A test can't store blobs, so store the
two builds of the app first (once per cluster):

```bash
monk blobs store --name monk-entities-test-spa-v1 src/aws-s3/test/e2e/spa-v1
monk blobs store --name monk-entities-test-spa-v2 src/aws-s3/test/e2e/spa-v2
monk entity test --e2e -v src/aws-s3 src/aws-cloudfront   # add --socket <socket> for another cluster
```

The stack has a bucket Monk creates, an origin access control, a distribution
reading the bucket through it that answers client routes with `index.html`, a
bucket policy granting only that distribution, the site deployed from a blob
(invalidating the distribution), and a probe container that fetches the site
over https. The test checks that `/` and a client route serve the build, and
that the bucket itself refuses; then deploys the second build and checks it
is served.

A distribution takes several minutes to deploy, and longer to disable and
delete: a run takes about half an hour. The test deletes what it made when
it ends; `--keep` leaves a failed run in place to look into. If a run is cut
short, check for distributions with the comment `monk-entities e2e test`, and
OACs and buckets named `monk-entities-test-*`.

## The example stack

```bash
monk load dist/aws-cloudfront/MANIFEST
monk load src/aws-cloudfront/test/stack-template.yaml
monk run -l aws-cloudfront-test/cloudfront-test-stack
monk do aws-cloudfront-test/test-basic-distribution/get-distribution-info
monk delete --force aws-cloudfront-test/cloudfront-test-stack
```

Every entity needs `permissions: { cloud: [aws] }`. The full SPA stack, with
aws-s3, is `spa-stack` in `../example.yaml`.
