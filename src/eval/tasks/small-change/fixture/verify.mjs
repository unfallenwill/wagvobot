import { TIMEOUT_MS } from "./config.mjs";

if (TIMEOUT_MS !== 30000) {
  console.error(`TIMEOUT_MS is ${TIMEOUT_MS}, expected 30000`);
  process.exit(1);
}
console.log("ok");
