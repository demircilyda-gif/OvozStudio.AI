import dotenv from "dotenv";
import path from "path";

/**
 * Must be the FIRST import of server.ts: modules in server/config read process.env while they load,
 * so .env has to be applied before any of them is evaluated.
 */

/** Project root. `npm start` runs a bundle from build/, so paths must not depend on the module location. */
export const APP_ROOT = process.cwd();

/** Keys injected by the host, captured before .env is applied. */
export const RUNTIME_ENV_KEYS = {
  API_KEY: (process.env.API_KEY || "").trim(),
  GEMINI_API_KEY: (process.env.GEMINI_API_KEY || "").trim(),
  GOOGLE_API_KEY: (process.env.GOOGLE_API_KEY || "").trim(),
};

// Does not override variables that the host has already set.
dotenv.config({ path: path.resolve(APP_ROOT, ".env") });
