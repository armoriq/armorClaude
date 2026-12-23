import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let pluginModule;

/** SDK 1.1's plugin module. It loads single SDK files, so a hook process loads no OpenTelemetry. */
export function plugin() {
  pluginModule ??= require("@armoriq/sdk-next/plugin");
  return pluginModule;
}

const edges = new Map();

/**
 * The edge for this config's login, one per (login origin, key) in this process. A hook process
 * passes inProcessHook, so the edge refuses work that would keep the hook alive.
 */
export function edgeFor(config, { inProcessHook }) {
  const key = JSON.stringify([config.backendEndpoint, config.apiKey, inProcessHook]);
  if (!edges.has(key)) {
    edges.set(
      key,
      plugin().createPluginEdge({
        loginOrigin: config.backendEndpoint,
        apiKey: config.apiKey || null,
        client: config.client,
        monitorAware: true,
        inProcessHook,
        ...(config.proxyEndpoint ? { proxyEndpoint: config.proxyEndpoint } : {}),
        ...(config.csrgEndpoint ? { csrgEndpoint: config.csrgEndpoint } : {}),
      })
    );
  }
  return edges.get(key);
}
