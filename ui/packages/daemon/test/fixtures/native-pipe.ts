// Stdio peer for the native transport tests (DMN-1730). Writes deliberately split and malformed records.
import { isObject } from "@omfp/core";

for await (const line of console) {
  const input: unknown = JSON.parse(line);
  if (!isObject(input)) throw new Error("Missing test operation");
  switch (input.op) {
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
