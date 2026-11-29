/**
 * The default implementations of the runtime ports (design S-3).
 *
 * The ports live in `src/runtime/ports/` and are types only. The system
 * implementations live here, in one directory, so that the gate check can
 * exclude exactly this directory and reject a direct use of the system time,
 * a timer or the system generator everywhere else in the runtime.
 *
 * @file The default implementations of the runtime ports.
 */
export { clockWithNow, systemClock } from "./clock.js";
export { systemRandom } from "./random.js";
