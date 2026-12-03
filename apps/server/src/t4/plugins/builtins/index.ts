import type { T4PluginId, T4PluginManifest } from "@t3tools/contracts";

export interface T4BuiltinPluginBundle {
  readonly id: T4PluginId;
  readonly defaultEnabled: boolean;
  readonly manifest: T4PluginManifest;
  readonly files: Readonly<Record<string, Buffer | string>>;
}

/**
 * Standard T4 Code builds ship with an empty built-in plugin catalog by default;
 * users install third-party or organization-specific plugins from local directories.
 */
export function getBuiltinPluginBundles(): ReadonlyArray<T4BuiltinPluginBundle> {
  return [];
}
