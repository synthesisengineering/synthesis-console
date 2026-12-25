import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { brandMark } from "./icons.js";

test("the header and compact favicon carry the Console prompt", () => {
  const small = readFileSync(new URL("../../public/favicon.svg", import.meta.url), "utf8");
  const header = brandMark("test-symbol");
  for (const svg of [small, header]) {
    expect(svg).toContain('viewBox="0 0 100 100"');
    for (const color of ["#213348", "#83CFF7", "#FFF8E9"]) expect(svg).toContain(color);
    expect(svg.match(/<path /g)).toHaveLength(2);
  }
  expect(header).toContain('class="test-symbol"');
  expect(header).toContain('aria-hidden="true"');
  expect(header).toContain('focusable="false"');
  expect(header).not.toContain("<title>");
  expect(small).toContain("<title>Synthesis Console</title>");
});
