# aws-iam tests

| File | What it is |
|------|------------|
| `iam.test.ts` | Offline tests against the fake IAM API in `fake-iam.ts` |
| `recorded.test.ts` | A policy, role and user against real IAM, replayed from `recordings/` |
| `faults.snap` | Fault exploration outcomes (`--explore --update`) |
| `iam.e2e.ts`, `e2e/iam.yaml` | End-to-end on a Monk cluster: a role, and a user whose key a container uses |
| `stack-template.yaml` | A stack to load and run by hand |

```bash
monk entity test src/aws-iam
monk entity test --explore src/aws-iam
(set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
 monk entity test --record --run recorded src/aws-iam)
monk entity test --e2e -v src/aws-iam
```

After recording, scrub `recordings/` before committing: account ID to
`123456789012`, `AIDA…`/`AROA…`/`ANPA…`/`AKIA…` IDs to placeholders, and
the `SecretAccessKey` of `CreateAccessKey` answers to `REDACTED`.

By hand, with the cluster's AWS credentials:

```bash
monk load dist/aws-iam/MANIFEST          # or a fresh `monk entity build src/aws-iam`
monk load src/aws-iam/test/stack-template.yaml
monk run -l aws-iam-test/stack
monk do aws-iam-test/user/get-user-info
monk delete --force aws-iam-test/stack
```
