import { TEST_RUNTIME_TMP_ENV } from "../../../src/lib/test-home-guard";

/**
 * Environment entries a spawned EasyProxy child needs to keep its Codex lock files inside the
 * test run's sandbox. `tests/preload.ts` sets the override for the test process; a child started
 * with an explicit (whitelist) environment loses it and would lock under the developer's shared
 * `/tmp/easyproxy-runtime-v1-<uid>`. The override is honoured only while the guard is armed, so
 * both entries travel together. Spread this into every whitelist child environment that can reach
 * a Codex write path (`epx start`, sync, restore).
 */
export function runtimeRootEnv(): Record<string, string> {
  const override = process.env[TEST_RUNTIME_TMP_ENV]?.trim();
  return override ? { EPX_TEST_HOME_GUARD: "1", [TEST_RUNTIME_TMP_ENV]: override } : {};
}
