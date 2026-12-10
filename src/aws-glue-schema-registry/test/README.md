# aws-glue-schema-registry tests

```bash
monk entity test src/aws-glue-schema-registry                    # offline: fakes and recorded replays
monk entity test --explore src/aws-glue-schema-registry          # with faults injected (outcomes in faults.snap)
monk entity test --explore --update src/aws-glue-schema-registry # accept changed outcomes

# Record the live test again (a real registry in us-east-1, deleted at the end)
set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
GLUE_TEST_SUFFIX=$(date +%s) monk entity test --record --run recorded src/aws-glue-schema-registry

# End-to-end on a Monk cluster whose AWS provider is set up
monk entity test --e2e src/aws-glue-schema-registry
```

| File | |
|---|---|
| `registry.test.ts`, `schema.test.ts`, `schema-version.test.ts` | lifecycle, adoption, evolution, metadata, actions and failures against `fake-glue.ts` |
| `recorded.test.ts` | a registry, a schema that evolves (and refuses a breaking change) and a version, against real Glue |
| `schemas.e2e.ts`, `e2e/schemas.yaml` | the same run by Monk, the schema evolving through `monk update` |
| `stack-template.yaml` | a stack to load by hand (`monk load`, `monk run -l aws-glue-schema-registry-test/stack`) |

After recording, replace the AWS account ID in `recordings/` with
123456789012.
