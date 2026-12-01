/**
 * Port resolution, done once for every reader.
 *
 * This lives in `bin/` rather than `server/` for a packaging reason: `files` in
 * package.json ships `bin/` and `dist/`, and the CLI needs this at runtime from an
 * npm install. The server gets it bundled into `dist/server.js` by esbuild, and
 * `vite.config.ts` imports it through `server/env.ts` to aim its dev proxy.
 *
 * It is plain JavaScript so the CLI can import it directly, with types read from
 * the JSDoc below by every side that imports it: that is how
 * `bin/version-compare.js` is already shared between this CLI and
 * `server/update-check.ts`. The CLI is dependency-free with no build step of its
 * own, so a TypeScript module would have to be hand-copied into it, and a hand-copy
 * is what this file exists to delete. The three readers used to disagree for real:
 * `PORT=7100`, an alias the user guide documents, bound the server and aimed the dev
 * proxy at 7100 while the CLI scanned from 6373, because the CLI's copy read only
 * the prefixed name.
 */

/**
 * A number a server could actually bind. One definition, because the rule was
 * written out in three places and they have to change together or the CLI's
 * idea of a usable port drifts from what this module will accept.
 *
 * @param {number} port
 * @returns {boolean}
 */
export function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 6373 spells "MDR" on a phone keypad, clear of the 3000-3010 range Next/Nest/CRA contend for. */
export const FALLBACK_PORT = 6373;

/**
 * First non-EMPTY candidate wins, and it has to be a port a server could bind.
 *
 * Blank counts as unset. A plain `??` keeps an empty string, which is how
 * `MD_REDLINE_PORT=""` used to beat a working `PORT` and reach
 * `Number.parseInt('')`. The resulting NaN was not just a wrong port: the server's
 * scan loop runs while `p < DEFAULT_PORT + MAX_PORT_ATTEMPTS`, false on the first
 * comparison, so it tried no port at all and died with "No available port found
 * (tried NaN-NaN)" while ignoring the port the user had set. An empty value is
 * easy to produce by accident: `export MD_REDLINE_PORT="$SOME_UNSET_VAR"` in a
 * profile, or a blank entry in a CI env block.
 *
 * A non-empty value that is not a usable port warns and defers to the next
 * candidate rather than throwing. The server reads this while its module is still
 * evaluating, before the startup chain that renders errors as one readable line,
 * and a typo in a port should not brick a local tool.
 *
 * The fallback is returned as given rather than coerced, so a caller that needs
 * to distinguish "nobody named a port" from "somebody named the default" can
 * pass null and be told, instead of decoding a sentinel port number that has to
 * stay outside the valid range to work.
 *
 * @template T
 * @param {Record<string, string | undefined>} env
 * @param {readonly string[]} names Candidates in priority order.
 * @param {T} fallback Used when no candidate holds a usable port.
 * @returns {number | T} A port between 1 and 65535, or `fallback`.
 */
export function resolvePort(env, names, fallback) {
  for (const name of names) {
    const raw = env[name];
    const value = raw?.trim();
    if (!value) continue;
    // Number, not parseInt: parseInt('7100nonsense') is 7100, which would start
    // the server somewhere the user never asked for.
    const port = Number(value);
    if (isValidPort(port)) return port;
    console.warn(`[md-redline] ${name}="${raw}" is not a valid port number; ignoring it.`);
  }
  return fallback;
}

/** Candidates for the API port, in priority order. */
const API_PORT_NAMES = /** @type {const} */ (['MD_REDLINE_PORT', 'PORT']);

/**
 * The API port the environment NAMES, or null when it names none.
 *
 * The difference from `resolveApiPort` is the whole point: that one cannot tell
 * an explicit `MD_REDLINE_PORT=6373` from nothing set at all, because both
 * arrive as 6373. A caller that needs to know whether the user pointed at a
 * specific server, rather than accepting whatever is running, has to ask this
 * instead.
 *
 * A value that is set but unusable is not a name: `resolvePort` has already
 * warned about it and moved on, and treating a typo as "the user named this"
 * would aim a command at a port nobody asked for.
 *
 * @param {Record<string, string | undefined>} [env] Defaults to `process.env`.
 * @returns {number | null}
 */
export function resolveNamedApiPort(env = process.env) {
  return resolvePort(env, API_PORT_NAMES, null);
}

/**
 * The API server's port. `PORT` is a documented alias for `MD_REDLINE_PORT`, kept
 * because it shipped; the prefixed name wins.
 *
 * @param {Record<string, string | undefined>} [env] Defaults to `process.env`.
 * @returns {number} A port between 1 and 65535.
 */
/**
 * The port MD_REDLINE_PORT names, or null. Only mdr's own variable makes a
 * port strict (that instance and no other, bound exactly; #58). `PORT` is a
 * generic name other apps export too (Next.js reads it), so it still picks the
 * port but keeps the old lenient lookup and bind.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number | null}
 */
export function resolveStrictApiPort(env = process.env) {
  return resolvePort(env, ['MD_REDLINE_PORT'], null);
}

export function resolveApiPort(env = process.env) {
  return resolveNamedApiPort(env) ?? FALLBACK_PORT;
}

export const FALLBACK_VITE_PORT = 5188;

/**
 * Port for the Vite dev client. No alias: this one only ever had the prefixed
 * name. Lives here, beside the API resolver, so the CLI looks for a dev client
 * where the server and vite.config.ts put it (#58).
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function resolveVitePort(env = process.env) {
  return resolvePort(env, ['MD_REDLINE_VITE_PORT'], FALLBACK_VITE_PORT);
}
