import { expect, test } from "bun:test";
import { WindowsCliToolchainCleanupError, type WindowsApplyAcquisition } from "../../src/codex/cli-update-job-store-windows";

const acquisition = {} as WindowsApplyAcquisition;

test("the toolchain cleanup error keeps its type and acquisition and carries the acquisition failure as cause", () => {
  const primary = new Error("acl verification failed");
  const error = new WindowsCliToolchainCleanupError(acquisition, { error: primary });
  expect(error).toBeInstanceOf(WindowsCliToolchainCleanupError);
  expect(error.message).toBe("toolchain_cleanup_unverified");
  expect(error.acquisition).toBe(acquisition);
  expect(error.cause).toBe(primary);
});

test("a cleanup failure without an acquisition failure carries no cause", () => {
  const error = new WindowsCliToolchainCleanupError(acquisition);
  expect(error.acquisition).toBe(acquisition);
  expect("cause" in error).toBe(false);
});
