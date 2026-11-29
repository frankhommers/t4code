import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListDivider } from "../../components/ui/ListDivider";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { icloudBackup, type ICloudBackupStatus } from "../../persistence/icloud-backup";
import { backupNowToICloud, restoreNowFromICloud } from "../../persistence/icloud-sync-runtime";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

function formatBackupTime(updatedAt: number): string {
  const date = new Date(updatedAt);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SettingsICloudBackupRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<ICloudBackupStatus>(() => icloudBackup.getStatus());
  const [busy, setBusy] = useState<"backup" | "restore" | "clear" | null>(null);

  const refreshStatus = () => {
    setStatus(icloudBackup.getStatus());
  };

  const toggleEnabled = (enabled: boolean) => {
    icloudBackup.updateConfig({ enabled });
    refreshStatus();
    if (enabled) {
      setBusy("backup");
      void backupNowToICloud().finally(() => {
        setBusy(null);
        refreshStatus();
      });
    }
  };

  const togglePreferences = (includePreferences: boolean) => {
    icloudBackup.updateConfig({ includePreferences });
    refreshStatus();
    if (includePreferences && status.config.enabled) {
      setBusy("backup");
      void backupNowToICloud().finally(() => {
        setBusy(null);
        refreshStatus();
      });
    }
  };

  const toggleEnvironments = (includeEnvironments: boolean) => {
    icloudBackup.updateConfig({ includeEnvironments });
    refreshStatus();
    if (includeEnvironments && status.config.enabled) {
      setBusy("backup");
      void backupNowToICloud().finally(() => {
        setBusy(null);
        refreshStatus();
      });
    }
  };

  const handleBackupNow = () => {
    setBusy("backup");
    void backupNowToICloud()
      .then((ok) => {
        refreshStatus();
        if (ok) {
          Dialog.alert(
            gt("Backed up to iCloud"),
            gt(
              "Your settings, environments, and credentials are saved to iCloud Keychain and will restore automatically after reinstalling.",
            ),
          );
        } else {
          Dialog.alert(
            gt("Nothing to back up"),
            gt(
              "Make sure iCloud Backup is turned on and iCloud Keychain is enabled in iOS Settings.",
            ),
          );
        }
      })
      .finally(() => setBusy(null));
  };

  const handleRestoreNow = () => {
    Dialog.confirm({
      title: gt("Restore from iCloud?"),
      message: gt(
        "This loads your latest settings, saved environments, and credentials from iCloud Keychain.",
      ),
      confirmText: gt("Restore"),
      onConfirm: () => {
        setBusy("restore");
        void restoreNowFromICloud()
          .then((result) => {
            refreshStatus();
            if (
              result.restoredPreferences ||
              result.restoredEnvironments ||
              result.restoredCloudAuth
            ) {
              Dialog.alert(
                gt("Restored from iCloud"),
                result.restoredEnvironments || result.restoredCloudAuth
                  ? gt(
                      "Settings and environments were restored. Reopen T4 Code if any environment does not reconnect immediately.",
                    )
                  : gt("Your settings were restored from iCloud."),
              );
            } else {
              Dialog.alert(
                gt("No iCloud backup found"),
                gt("Back up from another device signed into the same Apple Account first."),
              );
            }
          })
          .finally(() => setBusy(null));
      },
    });
  };

  const handleClearBackup = () => {
    Dialog.confirm({
      title: gt("Delete iCloud backup?"),
      message: gt(
        "This removes your T4 Code backup from iCloud Keychain across your devices. Local data on this device stays untouched.",
      ),
      confirmText: gt("Delete Backup"),
      destructive: true,
      onConfirm: () => {
        setBusy("clear");
        icloudBackup.clearBackup();
        refreshStatus();
        setBusy(null);
      },
    });
  };

  const isIOS = Platform.OS === "ios" && status.available;
  const manifest = status.manifest;
  const lastBackupValue = manifest
    ? `${formatBackupTime(manifest.updatedAt)} · ${manifest.deviceName}`
    : gt("Never");

  return (
    <SettingsScreen title={gt("iCloud Backup")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt(
            "Uses Apple's end-to-end encrypted iCloud Keychain to sync across your iPhone and iPad and restore everything automatically when you reinstall the app. Make sure Passwords & Keychain is turned on in iOS iCloud Settings.",
          )}
        >
          <ListToggleRow
            icon="cloud"
            iconTileTone="blue"
            label={gt("iCloud Backup")}
            value={isIOS && status.config.enabled}
            disabled={!isIOS || busy !== null}
            onValueChange={toggleEnabled}
          />
          <ListDivider inset="tile" />
          <ListRowLayout
            icon="checkmark.circle"
            iconTileTone="green"
            label={gt("iCloud status")}
            detail={
              !isIOS
                ? gt("Unavailable")
                : status.icloudSignedIn
                  ? gt("Signed in")
                  : gt("Not signed in")
            }
          />
          <ListDivider inset="tile" />
          <ListRowLayout
            icon="clock"
            iconTileTone="slate"
            label={gt("Last backup")}
            detail={lastBackupValue}
          />
        </SettingsSection>

        <SettingsSection title={gt("Included in backup")}>
          <ListToggleRow
            icon="slider.horizontal.3"
            iconTileTone="indigo"
            label={gt("App settings")}
            description={gt("Theme, language, font size, chat sorting, and saved views")}
            value={isIOS && status.config.includePreferences}
            disabled={!isIOS || !status.config.enabled || busy !== null}
            onValueChange={togglePreferences}
          />
          <ListDivider inset="tile" />
          <ListToggleRow
            icon="desktopcomputer"
            iconTileTone="purple"
            label={gt("Environments & credentials")}
            description={
              manifest && manifest.environmentCount > 0
                ? gt(
                    "{count, plural, one {{count} environment backed up} other {{count} environments backed up}}",
                    {
                      count: manifest.environmentCount,
                    },
                  )
                : gt("Saved servers, pairing tokens, and T4 Connect session")
            }
            value={isIOS && status.config.includeEnvironments}
            disabled={!isIOS || !status.config.enabled || busy !== null}
            onValueChange={toggleEnvironments}
          />
        </SettingsSection>

        {isIOS ? (
          <SettingsSection>
            <View>
              <ListActionRow
                icon="arrow.clockwise"
                label={busy === "backup" ? gt("Backing up…") : gt("Back up now")}
                disabled={!status.config.enabled || busy !== null}
                onPress={handleBackupNow}
              />
              <ListDivider inset="none" />
              <ListActionRow
                icon="arrow.down.circle"
                label={busy === "restore" ? gt("Restoring…") : gt("Restore from iCloud")}
                disabled={!manifest || busy !== null}
                onPress={handleRestoreNow}
              />
              {manifest ? (
                <>
                  <ListDivider inset="none" />
                  <ListActionRow
                    icon="trash"
                    label={gt("Delete iCloud backup")}
                    tone="danger"
                    disabled={busy !== null}
                    onPress={handleClearBackup}
                  />
                </>
              ) : null}
            </View>
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
