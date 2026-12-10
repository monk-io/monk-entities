# aws-s3 tests

| File | What it is |
|------|------------|
| `site.test.ts` | Offline tests against a fake S3 (`fake-s3.ts`): buckets, policies, site deployments from blobs and files |
| `recorded.test.ts` | A recorded run against real S3 (`recordings/`), plus failure cases built on it |
| `faults.snap` | What fault exploration found, accepted |
| `site.e2e.ts`, `e2e/site.yaml` | End-to-end on a Monk cluster: a bucket Monk creates, a CloudFront read policy, and a site deployed from a blob, then a new build |
| `e2e/spa-v1/`, `e2e/spa-v2/` | Two builds of a small single page app, stored as blobs for the end-to-end tests (also used by aws-cloudfront's) |
| `stack-template.yaml` | An example stack to load and run by hand |

## Offline

```bash
monk entity check src/aws-s3
monk entity test src/aws-s3
monk entity test --explore src/aws-s3          # with faults injected
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... monk entity test --record src/aws-s3   # record a new real run
```

## End to end

On a cluster with the AWS provider set up. A test can't store blobs, so store
the two builds first (once per cluster):

```bash
monk blobs store --name monk-entities-test-spa-v1 src/aws-s3/test/e2e/spa-v1
monk blobs store --name monk-entities-test-spa-v2 src/aws-s3/test/e2e/spa-v2
monk entity test --e2e -v src/aws-s3                  # add --socket <socket> for another cluster
```

The test names what it makes `monk-entities-test-<run id>` and deletes it when
it ends; `--keep` leaves a failed run in place to look into.

## The example stack

```bash
monk load dist/aws-s3/MANIFEST
monk load src/aws-s3/test/stack-template.yaml
monk run -l aws-s3-test/stack
monk do aws-s3-test/test-basic-bucket/get-bucket-info
monk delete --force aws-s3-test/stack
```

Bucket names are global across AWS accounts: change them if they are taken.
Every entity needs `permissions: { cloud: [aws] }`; a site deployment from a
blob also needs `blobs: [<blob name or pattern>]`.

After storing a new build under the same blob name, update the group the
deployment runs in (`monk update <namespace>/<group>`); a member of a group
can't be updated on its own.
