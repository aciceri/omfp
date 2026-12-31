// Stdio peer for the native transport tests (DMN-1730). Writes deliberately split and malformed records.
import { isObject } from "@omfp/core";

if (Bun.argv[2] === "hold") {
  process.on("SIGTERM", () => {});
  console.log(JSON.stringify({ child: "ready" }));
  // A bounded escape hatch even if the group cleanup is broken.
  await Bun.sleep(3000);
  await Bun.write("outlived-session", "still running");
  process.exit(0);
}

function leaveHelper(detached = false) {
  const child = Bun.spawn([process.execPath, import.meta.path, "hold"], {
    detached,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "ignore",
  });
  child.unref();
}

if (Bun.argv[2] === "check" || Bun.argv[2] === "detached") {
  leaveHelper(Bun.argv[2] === "detached");
  process.exit(0);
}

for await (const line of console) {
  const input: unknown = JSON.parse(line);
  if (!isObject(input)) throw new Error("Missing test operation");
  switch (input.op) {
    case "child": {
      leaveHelper();
      break;
    }
    case "split": {
      const bytes = new TextEncoder().encode(`${JSON.stringify({ reply: "☀" })}\n`);
      const cut = bytes.indexOf(226) + 1;
      await Bun.write(Bun.stdout, bytes.slice(0, cut));
      await Bun.write(Bun.stdout, bytes.slice(cut));
      break;
    }
    case "inspect":
      console.log(
        JSON.stringify({
          home: process.env.HOME,
          auth: process.env.OMFP_TEST_SHOULD_STAY_PRIVATE ?? null,
          cwd: process.cwd(),
        }),
      );
      break;
    case "bad":
      console.log("not JSON. private diagnostic.");
      break;
    case "truncated":
      await Bun.write(Bun.stdout, '{"truncated":');
      process.exit(0);
      break;
    case "large":
      console.log("x".repeat(513));
      break;
    case "exit":
      process.exit(12);
      break;
  }
}
