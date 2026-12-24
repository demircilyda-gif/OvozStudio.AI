// Production entry point (`npm start`). Runs the server bundle produced by `npm run build`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
process.chdir(root);
process.env.NODE_ENV ||= "production";

const bundle = path.join(root, "build", "server.mjs");
if (!fs.existsSync(bundle)) {
  console.error("build/server.mjs not found. Run `npm run build` first.");
  process.exit(1);
}
await import(pathToFileURL(bundle).href);
