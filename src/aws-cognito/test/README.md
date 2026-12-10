# AWS Cognito tests

## Offline

Fake Cognito and Price List APIs, plus a recorded run against real Cognito
(`recordings/`); no AWS account needed:

```bash
monk entity check src/aws-cognito
monk entity test src/aws-cognito
monk entity test --explore src/aws-cognito   # with faults injected; outcomes in faults.snap
```

## End to end, on a Monk cluster

`*.e2e.ts` run the monk YAML in `e2e/` on a Monk cluster with the AWS
provider, as users run it:

- `stack.e2e.ts` (`e2e/stack.yaml`): a user pool, a resource server with
  scopes, a public web client, a client_credentials client whose secret goes
  to a Monk secret, a user pool domain, and a container that gets an access
  token from the domain's token endpoint with that client's id and secret.
  Then the pools', clients' and others' actions, cost actions included.
- `trigger.e2e.ts` (`e2e/trigger.yaml`): a user pool with a PreSignUp Lambda
  trigger, with the function's IAM role (aws-iam), the function and the
  permission that lets Cognito invoke it (aws-lambda). Creating users shows
  Cognito calls the function.

The harness loads only the packages aws-cognito's code imports, so load
aws-iam and aws-lambda on the cluster first:

```bash
monk load dist/aws-iam/MANIFEST dist/aws-lambda/MANIFEST
monk entity test --e2e src/aws-cognito
monk entity test --e2e --keep src/aws-cognito   # leave a failed run in place
```

AWS names start with `monk-entities-test-` and carry the run's id; everything
a test runs is deleted when it ends. If a run is interrupted, look for
leftovers:

```bash
aws cognito-idp list-user-pools --max-results 60 \
  --query 'UserPools[?starts_with(Name, `monk-entities-test`)]'
aws cognito-idp delete-user-pool-domain --domain <domain> --user-pool-id <pool id>  # a domain first
aws cognito-idp delete-user-pool --user-pool-id <pool id>
```

## By hand

`stack-template.yaml` has every entity of the package; the commands to run
it are at its top.
