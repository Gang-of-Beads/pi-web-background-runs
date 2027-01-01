import { cp, rm } from "node:fs/promises";
import * as esbuild from "esbuild";

/**
 * PI WEB loads a plugin's browser module as-is, without an import map, so the browser entry is one
 * self-contained file. The server entry is loaded by the session daemon with Node's own loader and
 * is bundled the same way, so the package needs no runtime dependencies.
 */
await rm("dist", { recursive: true, force: true });
const shared = { bundle: true, format: "esm", target: "es2022", legalComments: "eof", logLevel: "info" };
await esbuild.build({ ...shared, entryPoints: ["src/pi-web-plugin.ts"], outfile: "dist/browser/pi-web-plugin.js", platform: "browser" });
await esbuild.build({ ...shared, entryPoints: ["src/server-plugin.ts"], outfile: "dist/server-plugin.js", platform: "node" });
/**
 * pi-background-tasks ships inside this package, file for file: the build this package needs is a
 * fork's tag, and npm 12 refuses to install a dependency that comes from a URL. It is copied rather
 * than bundled because its entries find their child extensions beside themselves.
 */
const TASKS = "node_modules/pi-background-tasks";
await cp(`${TASKS}/dist`, "dist/pi-background-tasks", { recursive: true, filter: (path) => !path.endsWith(".map") });
for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) await cp(`${TASKS}/${notice}`, `dist/pi-background-tasks/${notice}`);

/** The pi extensions: pi-background-tasks' two are re-exports of that copy, and the bridge is this package's own. */
const fromTheCopy = {
  name: "pi-background-tasks",
  setup: (build) => build.onResolve({ filter: /^pi-background-tasks\/dist\// }, ({ path }) => ({ path: path.replace("pi-background-tasks/dist", "../pi-background-tasks"), external: true })),
};
for (const name of ["anthropic-attribution", "background-tasks", "web-bridge"]) {
  await esbuild.build({ ...shared, entryPoints: [`src/extensions/${name}.ts`], outfile: `dist/extensions/${name}.js`, platform: "node", plugins: [fromTheCopy] });
}
