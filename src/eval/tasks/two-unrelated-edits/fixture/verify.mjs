import { greet } from "./greet.mjs";
import { add } from "./math.mjs";

const failures = [];
if (greet("Ada") !== "Hello, Ada!") failures.push("greet");
if (add(2, 3) !== 5) failures.push("add");
if (failures.length > 0) {
  console.error(`failing: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("ok");
