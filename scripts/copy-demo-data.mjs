import { copyFileSync } from "node:fs";

copyFileSync(
  new URL("../test/fixtures/wrong-port.json", import.meta.url),
  new URL("../dist/demo-data.json", import.meta.url),
);
