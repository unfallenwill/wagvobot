import { formatCents } from "./src/money.mjs";
import { mean } from "./src/stats.mjs";

const failures = [];
if (formatCents(1250) !== "$12.50") failures.push("formatCents(1250)");
if (formatCents(2000) !== "$20.00") failures.push("formatCents(2000)");
if (formatCents(0) !== "$0.00") failures.push("formatCents(0)");
if (mean([2, 4, 6]) !== 4) failures.push("mean([2, 4, 6])");
if (mean([10]) !== 10) failures.push("mean([10])");
if (mean([]) !== 0) failures.push("mean([])");
if (failures.length > 0) {
  console.error(`failing: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("ok");
