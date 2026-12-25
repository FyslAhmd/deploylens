import { randomInt } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";

const [reportsDir = "reports", recordFile = "day6-exercise.jsonl"] = process.argv.slice(2);
const cases = [
  {
    file: "wrong-port.json",
    scenario: "Nginx proxies to the wrong port while the app is reachable on the expected port.",
    nextCheck: "Check the proxy_pass destination in the on-disk Nginx config against the reachable expected port.",
  },
  {
    file: "stopped-app.json",
    scenario: "The app stopped while the Nginx proxy still points to the expected port.",
    nextCheck: "Check the app process and why nothing is listening on the expected port.",
  },
];

if (!stdin.isTTY || !stdout.isTTY) {
  throw new Error("Run the exercise directly in an interactive terminal.");
}

const chosen = cases[randomInt(cases.length)];
const { port, terminal } = JSON.parse(await readFile(join(reportsDir, chosen.file), "utf8"));
const prompt = createInterface({ input: stdin, output: stdout });

try {
  console.log("The lab proxy returned HTTP 502. Use the captured report to decide what to check next.");
  console.log(`\nRecorded command\n  deploylens scan port ${port} --domain api.example.test --nginx-config-dir <temporary config directory>\n`);
  console.log(terminal);
  const start = performance.now();
  const nextAction = (await prompt.question("What would you check next? ")).trim();
  const elapsedSeconds = Math.round((performance.now() - start) / 100) / 10;
  if (!nextAction) throw new Error("Enter a proposed next check before revealing the scenario.");
  const missingEvidence = (await prompt.question("What missing information made you hesitate? Enter 'none' if applicable. ")).trim();

  console.log(`\nScenario\n${chosen.scenario}\n\nExpected next check\n${chosen.nextCheck}\n`);
  const ledToRightAction = (await prompt.question("Did the first finding lead you to that next check? (yes/no) ")).trim();
  if (!/^(?:yes|no)$/iu.test(ledToRightAction)) throw new Error("Enter yes or no to record the outcome.");
  const outcome = {
    recordedAt: new Date().toISOString(),
    scenario: chosen.scenario,
    expectedNextCheck: chosen.nextCheck,
    nextAction,
    elapsedSeconds,
    missingEvidence,
    ledToRightAction: ledToRightAction.toLowerCase() === "yes",
  };
  await appendFile(recordFile, JSON.stringify(outcome) + "\n", { mode: 0o600 });
  console.log(`Recorded the outcome in ${recordFile}.`);
} finally {
  prompt.close();
}
