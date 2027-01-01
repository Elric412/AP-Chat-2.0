# Provider transcripts

Recorded normalized stream events from a real provider, replayed in CI by
`src/test/provider-transcripts.test.ts` through the real agent loop. No
credentials, network or tokens are needed to run them.

## Record

With a key available, run the live smoke suite in record mode:

```bash
RUN_PROVIDER_SMOKE=1 RECORD_PROVIDER_TRANSCRIPTS=1 \
  OPENAI_API_KEY=… npx vitest run src/test/provider-smoke.test.ts
```

Each provider that ran writes `<provider>-tool-call.json` here. Commit the
fixture. Review the diff before committing: it contains the model's real
output, so treat it like any other committed artifact.

## Replay

`npm test` picks every `*.json` in this directory up automatically. To add a
specific scenario, record it with the same tool contract
(`src/test/support/tool-call-case.ts`) so the assertions still apply.

A transcript proves the runtime handles the recorded wire shape. It does not
prove the provider behaves that way today — re-record when providers change or
models are retired.
