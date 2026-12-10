# aws-lambda tests

- `lambda.test.ts`, `blob.test.ts`: offline tests against the fake Lambda API in
  `fake-lambda.ts`.
- `recorded.test.ts`: a run against the real Lambda API, replayed from `recordings/`.
- `function.e2e.ts`: an end-to-end run of `e2e/function.yaml` on a Monk cluster (see the
  package README for the blobs and the aws-iam package it needs there).
- `stack-template.yaml` (loaded by `MANIFEST`, which also stores `lambda-test-code/` as a blob):
  an example stack to run by hand.

```bash
monk entity test src/aws-lambda
monk entity test --explore src/aws-lambda
monk entity test --e2e src/aws-lambda
```
