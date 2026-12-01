import { describe, expect, it } from "vite-plus/test";
import withWidgetMultiProviderIntent from "./withWidgetMultiProviderIntent.cjs";

const SAMPLE_GENERATED_SWIFT = `import WidgetKit
import SwiftUI
import AppIntents
internal import ExpoWidgets

// AppIntent
struct SubscriptionUsageConfigurationAppIntent: WidgetConfigurationIntent {
  static var title: LocalizedStringResource = "Subscription usage Configuration"
  static var description: LocalizedStringResource = "Choose which providers and limit period to show."

  @Parameter(title: "Providers", default: SubscriptionUsageProviderEnum.all)
  var provider: SubscriptionUsageProviderEnum
  @Parameter(title: "Limit period", default: SubscriptionUsagePeriodEnum.auto)
  var period: SubscriptionUsagePeriodEnum

  func perform() async throws -> some IntentResult {
    return .result()
  }
}

enum SubscriptionUsageProviderEnum: String, CaseIterable, AppEnum {
  case all
  case codex

  static var typeDisplayRepresentation = TypeDisplayRepresentation(name: "Providers")

  static var caseDisplayRepresentations: [SubscriptionUsageProviderEnum: DisplayRepresentation] = [
    .all: DisplayRepresentation(title: "All (in app order)"),
    .codex: DisplayRepresentation(title: "Codex")
  ]
}

enum SubscriptionUsagePeriodEnum: String, CaseIterable, AppEnum {
  case auto
  case weekly
}

struct SubscriptionUsageEntryView: View {
  private var widgetEnvironment: [String: Any] {
    var env: [String: Any] = [:]
    env["configuration"] = [
      "provider": entry.configuration.provider.rawValue,
      "period": entry.configuration.period.rawValue
    ]
    return env
  }
}
`;

describe("withWidgetMultiProviderIntent", () => {
  it("upgrades SubscriptionUsage.swift to an ordered multi-select AppEntity parameter", () => {
    const patched =
      withWidgetMultiProviderIntent.patchSubscriptionUsageSwift(SAMPLE_GENERATED_SWIFT);
    expect(patched).toContain("struct SubscriptionUsageProviderEntity: AppEntity");
    expect(patched).toContain("var providers: [SubscriptionUsageProviderEntity]?");
    expect(patched).toContain("__expo_widgets_SubscriptionUsage_timeline");
    expect(patched).toContain('"providers": selectedProviderIds');
    expect(patched).toContain("enum SubscriptionUsagePeriodEnum");
    expect(patched).not.toContain("enum SubscriptionUsageProviderEnum");
    expect(patched).not.toContain("@available(iOS 17.0, *)");

    // Idempotent on second pass.
    expect(withWidgetMultiProviderIntent.patchSubscriptionUsageSwift(patched)).toBe(patched);
  });
});
