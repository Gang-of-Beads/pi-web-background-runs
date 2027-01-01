/**
 * The pi extension this package installs: pi-background-tasks as its own build, which build.mjs puts
 * beside this one, so its fixes arrive with a version bump and are never edited here.
 */
// @ts-expect-error The dependency publishes its built extension without declarations.
import backgroundTasks from "pi-background-tasks/dist/extensions/background-tasks.js";
import { unlessSeparate } from "../extension/separateInstall.js";

export default unlessSeparate(backgroundTasks as (pi: never) => unknown, true);
