# aws-sqs tests

```bash
monk entity test src/aws-sqs                    # offline: fakes and recorded replays
monk entity test --explore src/aws-sqs          # with faults injected (outcomes in faults.snap)
monk entity test --explore --update src/aws-sqs # accept changed outcomes

# Record the live tests again (real queues in us-east-1, deleted at the end).
# A deleted queue's name can't be reused for 60 seconds, so names carry a suffix.
set -a; . <file with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY>; set +a
SQS_TEST_SUFFIX=$(date +%s) monk entity test --record --run recorded src/aws-sqs

# End-to-end on a Monk cluster whose AWS provider is set up
monk entity test --e2e src/aws-sqs
```

| File | |
|---|---|
| `queue.test.ts` | lifecycle, adoption, updates, actions and failures against `fake-sqs.ts` |
| `costs.test.ts` | cost actions against `fake-aws-extras.ts` (Price List API, CloudWatch) |
| `recorded.test.ts` | a queue with a dead-letter queue, and a FIFO queue, against real SQS |
| `queues.e2e.ts`, `e2e/queues.yaml` | the same wiring run by Monk, with messages sent through the actions |
| `stack-template.yaml` | a stack to load by hand (`monk load`, `monk run -l aws-sqs-test/stack`) |

After recording, replace the AWS account ID in `recordings/` with
123456789012 and any `AIDA…`/`AROA…` IDs with placeholders.
