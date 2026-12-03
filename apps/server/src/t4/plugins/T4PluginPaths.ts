// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  T4_PLUGIN_MAX_ICON_BYTES,
  T4_PLUGIN_MAX_TOTAL_ICONS_BYTES,
  T4_PLUGIN_SUPPORTED_CONTRIBUTES_KEYS,
  T4PluginError,
  T4PluginManifest,
  type T4PluginId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeManifest = Schema.decodeUnknownSync(T4PluginManifest);

export const T4_PLUGIN_MANIFEST_FILENAME = "t4-plugin.json";
export const T4_PLUGIN_REGISTRY_FILENAME = "t4-registry.json";

export interface T4PluginLayoutPaths {
  readonly rootDir: string;
  readonly registryPath: string;
  readonly packagesDir: string;
  readonly dataDir: string;
  readonly logsDir: string;
}

export function resolvePluginLayoutPaths(stateDir: string): T4PluginLayoutPaths {
  const rootDir = NodePath.join(stateDir, "plugins");
  return {
    rootDir,
    registryPath: NodePath.join(rootDir, T4_PLUGIN_REGISTRY_FILENAME),
    packagesDir: NodePath.join(rootDir, "packages"),
    dataDir: NodePath.join(rootDir, "data"),
    logsDir: NodePath.join(rootDir, "logs"),
  };
}

export function resolvePluginPackageDir(
  layout: T4PluginLayoutPaths,
  pluginId: T4PluginId,
  version: string,
  packageHash: string,
): string {
  const safeVersion = version.replace(/[^a-zA-Z0-9._-]/gu, "_");
  return NodePath.join(layout.packagesDir, pluginId, `${safeVersion}-${packageHash.slice(0, 12)}`);
}

export function resolvePluginDataDir(layout: T4PluginLayoutPaths, pluginId: T4PluginId): string {
  return NodePath.join(layout.dataDir, pluginId);
}

export function resolvePluginConfigPath(layout: T4PluginLayoutPaths, pluginId: T4PluginId): string {
  return NodePath.join(resolvePluginDataDir(layout, pluginId), "config.json");
}

export function resolvePluginCachePath(layout: T4PluginLayoutPaths, pluginId: T4PluginId): string {
  return NodePath.join(resolvePluginDataDir(layout, pluginId), "cache.sqlite");
}

export function resolvePluginFilesDir(layout: T4PluginLayoutPaths, pluginId: T4PluginId): string {
  return NodePath.join(resolvePluginDataDir(layout, pluginId), "files");
}

export function resolvePluginLogPath(layout: T4PluginLayoutPaths, pluginId: T4PluginId): string {
  return NodePath.join(layout.logsDir, `${pluginId}.log`);
}

export function pluginSecretName(pluginId: T4PluginId, key: string): string {
  const safeKey = key.replace(/[^a-zA-Z0-9._-]/gu, "_");
  // Prefixing pluginId length prevents collisions such as ("aa","bb.c") vs ("aa.bb","c").
  return `t4-plugin.${pluginId.length}_${pluginId}.${safeKey}`;
}

export function resolveSafeSubpath(rootDir: string, relativePath: string): string {
  if (!relativePath || NodePath.isAbsolute(relativePath)) {
    throw new T4PluginError({
      code: "validation",
      message: `Plugin path must be relative: ${relativePath}`,
    });
  }
  const resolvedRoot = NodePath.resolve(rootDir);
  const resolvedTarget = NodePath.resolve(resolvedRoot, relativePath);
  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    throw new T4PluginError({
      code: "validation",
      message: `Plugin path escapes package root: ${relativePath}`,
    });
  }
  return resolvedTarget;
}

function collectDirectoryFiles(rootDir: string, currentDir = rootDir): string[] {
  const entries = NodeFS.readdirSync(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === ".git") continue;
    const fullPath = NodePath.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin package cannot contain symbolic links: ${NodePath.relative(rootDir, fullPath)}`,
      });
    }
    if (entry.isDirectory()) {
      files.push(...collectDirectoryFiles(rootDir, fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

export function computePackageDirectoryHash(packageDir: string): string {
  const resolvedRoot = NodePath.resolve(packageDir);
  const files = collectDirectoryFiles(resolvedRoot).toSorted((a, b) => a.localeCompare(b));
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    const rel = NodePath.relative(resolvedRoot, file).split(NodePath.sep).join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(NodeFS.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function isPngBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

export interface ValidatedPluginPackage {
  readonly manifest: T4PluginManifest;
  readonly packageHash: string;
  readonly icons: Readonly<Record<string, string>>;
}

export function validateAndLoadPluginPackage(packageDir: string): ValidatedPluginPackage {
  const resolvedRoot = NodePath.resolve(packageDir);
  if (!NodeFS.existsSync(resolvedRoot) || !NodeFS.statSync(resolvedRoot).isDirectory()) {
    throw new T4PluginError({
      code: "not_found",
      message: `Plugin directory not found: ${resolvedRoot}`,
    });
  }

  const manifestPath = NodePath.join(resolvedRoot, T4_PLUGIN_MANIFEST_FILENAME);
  if (!NodeFS.existsSync(manifestPath)) {
    throw new T4PluginError({
      code: "validation",
      message: `Missing ${T4_PLUGIN_MANIFEST_FILENAME} in ${resolvedRoot}`,
    });
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new T4PluginError({
      code: "validation",
      message: `Invalid JSON in ${T4_PLUGIN_MANIFEST_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  if (
    parsedRaw &&
    typeof parsedRaw === "object" &&
    "contributes" in parsedRaw &&
    parsedRaw.contributes &&
    typeof parsedRaw.contributes === "object"
  ) {
    for (const key of Object.keys(parsedRaw.contributes as Record<string, unknown>)) {
      if (!T4_PLUGIN_SUPPORTED_CONTRIBUTES_KEYS.has(key)) {
        throw new T4PluginError({
          code: "validation",
          message: `Unsupported contribution point in ${T4_PLUGIN_MANIFEST_FILENAME}: '${key}'`,
        });
      }
    }
  }

  let manifest: T4PluginManifest;
  try {
    manifest = decodeManifest(parsedRaw);
  } catch (error) {
    throw new T4PluginError({
      code: "validation",
      message: `Invalid ${T4_PLUGIN_MANIFEST_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  if (manifest.execution === "exec") {
    if (!manifest.main) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' uses execution="exec" and must declare a 'main' entry file.`,
      });
    }
    const mainPath = resolveSafeSubpath(resolvedRoot, manifest.main);
    if (!NodeFS.existsSync(mainPath) || !NodeFS.statSync(mainPath).isFile()) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' main entry file not found: ${manifest.main}`,
      });
    }
  }

  // Validate icons (PNG only, bounded byte size) and load as data URIs.
  const icons: Record<string, string> = {};
  let totalIconBytes = 0;
  for (const [iconKey, iconRelPath] of Object.entries(manifest.icons)) {
    const iconFullPath = resolveSafeSubpath(resolvedRoot, iconRelPath);
    if (!NodeFS.existsSync(iconFullPath) || !NodeFS.statSync(iconFullPath).isFile()) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' icon '${iconKey}' not found at ${iconRelPath}`,
      });
    }
    const buf = NodeFS.readFileSync(iconFullPath);
    if (buf.byteLength > T4_PLUGIN_MAX_ICON_BYTES) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' icon '${iconKey}' exceeds ${T4_PLUGIN_MAX_ICON_BYTES} bytes.`,
      });
    }
    totalIconBytes += buf.byteLength;
    if (totalIconBytes > T4_PLUGIN_MAX_TOTAL_ICONS_BYTES) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' total icons exceed ${T4_PLUGIN_MAX_TOTAL_ICONS_BYTES} bytes.`,
      });
    }
    if (!isPngBuffer(buf)) {
      throw new T4PluginError({
        code: "validation",
        message: `Plugin '${manifest.id}' icon '${iconKey}' must be a valid PNG file.`,
      });
    }
    icons[iconKey] = `data:image/png;base64,${buf.toString("base64")}`;
  }

  // Validate link resolver route icons and host patterns.
  for (const resolver of manifest.contributes.linkResolvers ?? []) {
    for (const host of resolver.hosts) {
      const trimmed = host.trim();
      if (!trimmed || (trimmed.includes("*") && !trimmed.startsWith("*."))) {
        throw new T4PluginError({
          code: "validation",
          message: `Plugin '${manifest.id}' has invalid host pattern '${host}'. Only exact hosts or '*.domain' wildcards are allowed.`,
        });
      }
    }
    for (const route of resolver.routes) {
      if (!Object.hasOwn(icons, route.icon)) {
        throw new T4PluginError({
          code: "validation",
          message: `Plugin '${manifest.id}' route '${route.path}' references unknown icon '${route.icon}'.`,
        });
      }
    }
  }

  const packageHash = computePackageDirectoryHash(resolvedRoot);
  return { manifest, packageHash, icons };
}

export function copyPluginDirectory(sourceDir: string, destinationDir: string): void {
  const resolvedSource = NodePath.resolve(sourceDir);
  const files = collectDirectoryFiles(resolvedSource);
  NodeFS.mkdirSync(destinationDir, { recursive: true });
  for (const file of files) {
    const rel = NodePath.relative(resolvedSource, file);
    const target = NodePath.join(destinationDir, rel);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(file, target);
  }
}
