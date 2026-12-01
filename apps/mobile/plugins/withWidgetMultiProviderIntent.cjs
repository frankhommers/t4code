const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

const TARGET_NAME = "ExpoWidgetsTarget";
const WIDGET_SWIFT_FILE = "SubscriptionUsage.swift";

const MULTI_PROVIDER_SWIFT = `// AppIntent (multi-select & ordered provider list synced from App Group timeline)
@available(iOS 17.0, *)
struct SubscriptionUsageProviderEntity: AppEntity {
  static var typeDisplayRepresentation = TypeDisplayRepresentation(name: "Provider")
  static var defaultQuery = SubscriptionUsageProviderQuery()

  var id: String
  var name: String

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\\(name)")
  }
}

@available(iOS 17.0, *)
struct SubscriptionUsageProviderQuery: EntityQuery {
  private static let fallbackProviders: [SubscriptionUsageProviderEntity] = [
    SubscriptionUsageProviderEntity(id: "codex", name: "Codex"),
    SubscriptionUsageProviderEntity(id: "claudeAgent", name: "Claude"),
    SubscriptionUsageProviderEntity(id: "antigravity", name: "Antigravity"),
    SubscriptionUsageProviderEntity(id: "cursor", name: "Cursor"),
    SubscriptionUsageProviderEntity(id: "grok", name: "Grok"),
  ]

  private func loadAvailableProviders() -> [SubscriptionUsageProviderEntity] {
    var result: [SubscriptionUsageProviderEntity] = []
    var seen = Set<String>()
    if let timeline = WidgetsStorage.getArray(forKey: "__expo_widgets_SubscriptionUsage_timeline"),
       let first = timeline.first as? [String: Any],
       let props = first["props"] as? [String: Any],
       let providers = props["providers"] as? [[String: Any]] {
      for entry in providers {
        guard let driver = entry["driver"] as? String, !driver.isEmpty else { continue }
        let name = (entry["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? driver
        if seen.insert(driver).inserted {
          result.append(SubscriptionUsageProviderEntity(id: driver, name: name))
        }
      }
    }
    for fallback in Self.fallbackProviders {
      if seen.insert(fallback.id).inserted {
        result.append(fallback)
      }
    }
    return result
  }

  func entities(for identifiers: [String]) async throws -> [SubscriptionUsageProviderEntity] {
    let available = loadAvailableProviders()
    let byId = Dictionary(uniqueKeysWithValues: available.map { ($0.id, $0) })
    return identifiers.map { id in
      byId[id] ?? SubscriptionUsageProviderEntity(id: id, name: id)
    }
  }

  func suggestedEntities() async throws -> [SubscriptionUsageProviderEntity] {
    return loadAvailableProviders()
  }

  func defaultResult() async -> SubscriptionUsageProviderEntity? {
    return nil
  }
}

@available(iOS 17.0, *)
struct SubscriptionUsageConfigurationAppIntent: WidgetConfigurationIntent {
  static var title: LocalizedStringResource = "Subscription usage Configuration"
  static var description: LocalizedStringResource = "Choose which providers and limit period to show. Leave Providers empty to show all in T4 Code order."

  @Parameter(title: "Providers")
  var providers: [SubscriptionUsageProviderEntity]?

  @Parameter(title: "Limit period", default: SubscriptionUsagePeriodEnum.auto)
  var period: SubscriptionUsagePeriodEnum

  func perform() async throws -> some IntentResult {
    return .result()
  }
}`;

function patchSubscriptionUsageSwift(source) {
  if (source.includes("struct SubscriptionUsageProviderEntity: AppEntity")) {
    return source;
  }
  const intentPattern =
    /\/\/ AppIntent\nstruct SubscriptionUsageConfigurationAppIntent: WidgetConfigurationIntent \{[\s\S]*?\n\}\n\nenum SubscriptionUsageProviderEnum: String, CaseIterable, AppEnum \{[\s\S]*?\n\}/;
  if (!intentPattern.test(source)) {
    throw new Error(
      "withWidgetMultiProviderIntent could not locate generated SubscriptionUsageConfigurationAppIntent block",
    );
  }
  let patched = source.replace(intentPattern, MULTI_PROVIDER_SWIFT);

  const envPattern =
    /env\["configuration"\] = \[\n\s*"provider": entry\.configuration\.provider\.rawValue,\n\s*"period": entry\.configuration\.period\.rawValue\n\s*\]/;
  if (!envPattern.test(patched)) {
    throw new Error(
      "withWidgetMultiProviderIntent could not locate generated SubscriptionUsageEntryView configuration dictionary",
    );
  }
  patched = patched.replace(
    envPattern,
    `let selectedProviderIds = (entry.configuration.providers ?? []).map { $0.id }
    env["configuration"] = [
      "providers": selectedProviderIds,
      "provider": selectedProviderIds.count == 1 ? selectedProviderIds[0] : "all",
      "period": entry.configuration.period.rawValue
    ]`,
  );
  return patched;
}

function patchWidgetSwiftFile(platformProjectRoot) {
  const swiftPath = path.join(platformProjectRoot, TARGET_NAME, WIDGET_SWIFT_FILE);
  if (!fs.existsSync(swiftPath)) return false;
  const source = fs.readFileSync(swiftPath, "utf8");
  const patched = patchSubscriptionUsageSwift(source);
  if (patched !== source) {
    fs.writeFileSync(swiftPath, patched, "utf8");
    return true;
  }
  return false;
}

function withWidgetMultiProviderIntent(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      patchWidgetSwiftFile(cfg.modRequest.platformProjectRoot);
      return cfg;
    },
  ]);
}

withWidgetMultiProviderIntent.patchSubscriptionUsageSwift = patchSubscriptionUsageSwift;
withWidgetMultiProviderIntent.patchWidgetSwiftFile = patchWidgetSwiftFile;

module.exports = withWidgetMultiProviderIntent;
