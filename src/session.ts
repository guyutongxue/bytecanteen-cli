import { SmartCanteenClient } from "./client.ts";

const client = new SmartCanteenClient();

client.login().then(
  (sessionId) => {
    process.stdout.write(`${sessionId}\n`);
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
