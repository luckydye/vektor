/**
 * Loads the shell from a module of its own, made by `make build-worker`. Bundled with the rest, it
 * would count against the startup limit of the Worker.
 */
export const loadShell = () => import("./just-bash.mjs");
