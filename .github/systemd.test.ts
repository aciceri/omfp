// The Linux user unit shipped by the packages (ENV-067), without running systemd.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// spec: ENV-067
test("the packaged daemon unit continues after a child is OOM-killed", () => {
  const unit = readFileSync(new URL("../contrib/systemd/omfp.service", import.meta.url), "utf8");
  const service = unit.split("[Service]\n")[1]?.split("\n[")[0];
  expect(service?.split("\n")).toContain("OOMPolicy=continue");
  expect(service?.split("\n")).toContain("Environment=OMFP_SYSTEMD_SERVICE=1");
});
