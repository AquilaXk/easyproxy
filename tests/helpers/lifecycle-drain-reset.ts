/**
 * Starts every case with an open server lifecycle.
 *
 * `drainAndShutdown` sets a process-lifetime latch in src/server/lifecycle.ts, and
 * `beginShutdownDrain` / `acquireTemporaryDrain` set state that only
 * `resetLifecycleDrainStateForTests` clears. Many files drain a proxy at the end of each case and
 * never reset: their later cases only call the management API, so nothing notices. A case that
 * needs admission (`tryAdmitTurn`, a Messages or Responses request) then gets null or a 503 for a
 * reason that lives in a different file. In one `bun test <dirs>` process, tests/clients/
 * omo-responses-loop.test.ts left the latch set and about 78 tests in tests/claude-integration/
 * failed that way.
 *
 * The preload calls this before each case, so a case never inherits a drain it did not start. It
 * resets only while a drain is set, which keeps other test-only lifecycle overrides intact. A case
 * that wants a drain starts it itself, after this hook has run.
 */
import { isDraining, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import {
  didRunDrainStartHooks,
  didRunOptionalShutdownHooks,
  resetOptionalShutdownHookLatchesForTests,
} from "../../src/lib/optional-shutdown-hooks";
import {
  isBackgroundShellShutdownStarted,
  resetBackgroundShellShutdownLatchForTests,
} from "../../src/adapters/cursor/native-exec-shell";

/** True when an inherited drain or shutdown latch was cleared. */
export function clearInheritedLifecycleDrain(): boolean {
  let cleared = false;
  if (isDraining()) {
    resetLifecycleDrainStateForTests();
    cleared = true;
  }
  if (didRunDrainStartHooks() || didRunOptionalShutdownHooks()) {
    resetOptionalShutdownHookLatchesForTests();
    cleared = true;
  }
  if (isBackgroundShellShutdownStarted()) {
    resetBackgroundShellShutdownLatchForTests();
    cleared = true;
  }
  return cleared;
}
