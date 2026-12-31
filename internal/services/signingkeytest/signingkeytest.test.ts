// Runs the shared signing-key scenarios against the fake AWS
// Secrets Manager, as the Go aws provider package does.

import test from "node:test";

import { keysModeAwssm } from "../../../config/apps.ts";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../config/config.ts";
import { resetServicesDepsForTest } from "../request_context.ts";
import { run, useAwsSecrets } from "./signingkeytest.ts";

test("signing keys against fake AWS Secrets Manager", async () => {
  resetConfigForTest();
  initConfigDefaults((key) => (key === "DB_URL" ? "postgres://fake" : ""));
  const set = useAwsSecrets();
  const suffix = Math.floor(performance.now()).toString(36);
  try {
    await run(keysModeAwssm, (secret) => `xprem-test-${suffix}/${secret}`, set);
  } finally {
    resetServicesDepsForTest();
  }
});
