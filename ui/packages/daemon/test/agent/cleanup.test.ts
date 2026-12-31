// Resource custody, including partial startup and nested cleanup failures (DMN-1781).
import { expect, test } from "bun:test";
import { NativeResources } from "../../src/native/resources.ts";
import { RpcFailure, toRpcError } from "../../src/rpc.ts";

// spec: DMN-1781
test("a failed start releases everything it acquired in reverse order and preserves both failures", async () => {
  const saved: string[] = [];
  const scope = new NativeResources();
  scope.defer("journal", () => {
    saved.push("journal");
    throw Object.assign(new Error("private filename"), { code: "EIO" });
  });
  scope.defer("bridge", async () => {
    saved.push("bridge");
  });
  scope.defer("session", async () => {
    saved.push("session");
    throw new Error("private SDK detail");
  });
  const error = await scope
    .failed(
      new RpcFailure("conflict", "Cannot resume this session. Check its journal.", {
        effect: "unknown",
        stage: "resume",
      }),
    )
    .catch(toRpcError);
  expect(error).toEqual({
    code: "conflict",
    message: expect.stringContaining("Cannot resume"),
    details: {
      effect: "unknown",
      stage: "resume",
      cleanup: [
        { resource: "session", code: "unavailable" },
        { resource: "journal", code: "EIO" },
      ],
    },
  });
  expect(Object.isFrozen(error.details)).toBe(true);
  expect(saved).toEqual(["session", "bridge", "journal"]);
  await expect(scope.close()).rejects.toThrow("session");
  expect(saved).toHaveLength(3);
});

// spec: DMN-1781
test("an early failure releases only the journal and never returns raw startup diagnostics", async () => {
  let disposed = 0;
  const scope = new NativeResources();
  scope.defer("journal", () => {
    disposed++;
  });
  const fault = await scope.failed(new Error("private initialization")).catch(toRpcError);
  expect(fault.code).toBe("thread_failed");
  expect(fault.message).toContain("No prompt was sent");
  expect(JSON.stringify(fault)).not.toContain("private");
  expect(disposed).toBe(1);
});

// spec: DMN-1781
test("overlapping drains close the session once and both wait for release", async () => {
  const gate = Promise.withResolvers<void>();
  const scope = new NativeResources();
  let calls = 0;
  scope.defer("session", async () => {
    calls++;
    await gate.promise;
    calls++;
  });
  const first = scope.close(),
    second = scope.close();
  expect(calls).toBe(1);
  gate.resolve();
  await Promise.all([first, second]);
  expect(calls).toBe(2);
});

// spec: DMN-1782, DMN-1824
test("only the starting caller can attest a setup refusal and uncertainty is never refundable", async () => {
  const { startFailure, refusal } = await import("../../src/refusal.ts");
  const cause = new RpcFailure("unauthorized", "The account changed. No input was accepted. Check the profile.");
  const stopped = startFailure(cause);
  expect(refusal(stopped)).toBe("unauthorized");
  const reply = structuredClone(toRpcError(stopped));
  expect(refusal(new RpcFailure(reply.code, reply.message, reply.details))).toBeUndefined();
  expect(
    refusal(
      startFailure(new RpcFailure("conflict", "An earlier turn may have run. Inspect it.", { effect: "unknown" })),
    ),
  ).toBeUndefined();
  expect(refusal(startFailure(new RpcFailure("deadline", "No reply arrived. Inspect the session.")))).toBeUndefined();
  const pending = startFailure(new RpcFailure("conflict", "Check the previous turn.", { previousEffect: "unknown" }));
  expect(refusal(pending)).toBeUndefined();
  expect(pending.details).toEqual({ previousEffect: "unknown" });
  expect(refusal(new RpcFailure("unsupported", "This command is unavailable. Use another agent."))).toBe("unsupported");
});
