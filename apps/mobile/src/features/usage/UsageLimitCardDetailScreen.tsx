import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type UsageLimitsCardDisplayPreference } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectMergedMagpieQuotaGroups,
  collectMergedUsageLimitBalances,
  isAntigravityThirdPartyWindow,
  remainingPercent,
  type LimitAccount,
} from "@t3tools/shared/usageLimits";
import { cursorUsageWindowDetails } from "@t3tools/shared/usageLimitsCopy";
import {
  balanceUsageLimitCardKey,
  cleanCardDisplayPreference,
  magpieUsageLimitCardKey,
  moveUsageCardAccount,
  nativeUsageAccountLegacyKeys,
  nativeUsageAccountPreferenceKey,
  nativeUsageLimitCardKey,
  resolveUsageCardAccounts,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { UsageBrandIcon } from "./UsageBrandIcon";
import { ResetCredits, resetLabels } from "./UsageLimitsSection";
import { useSyncedUsageLimitsDisplay } from "./useSyncedUsageLimitsDisplay";

export type UsageLimitCardDetailScreenProps = StaticScreenProps<{
  cardKey: string;
  environmentIds: readonly string[] | null;
}>;

interface MobileDetailWindow {
  readonly id: string;
  readonly kind: "session" | "weekly" | "monthly" | "other";
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
  readonly windowDurationMins?: number | undefined;
}

interface MobileDetailAccount {
  readonly key: string;
  readonly legacyKeys?: readonly string[] | undefined;
  readonly defaultLabel: string;
  readonly plan?: string | undefined;
  readonly email?: string | undefined;
  readonly hueSeed: string;
  readonly windows: readonly MobileDetailWindow[];
  readonly nativeAccount?: LimitAccount | undefined;
  readonly environments?: readonly string[] | undefined;
}

function accountHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function labelInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  if (trimmed.includes("@")) {
    const [local = "", domain = ""] = trimmed.split("@");
    return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
  }
  const ascii = trimmed.replace(/[^A-Za-z0-9]/g, "");
  if (ascii.length >= 2 && /^[\x00-\x7F\s._-]+$/.test(trimmed)) {
    return ascii.slice(0, 2).toUpperCase();
  }
  return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

function AliasInputField({
  initialAlias,
  placeholder,
  onCommit,
}: {
  readonly initialAlias: string;
  readonly placeholder: string;
  readonly onCommit: (nextAlias: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(initialAlias);
  const [synced, setSynced] = useState(initialAlias);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCommittedRef = useRef(initialAlias);
  const draftRef = useRef(initialAlias);
  const onCommitRef = useRef(onCommit);
  if (synced !== initialAlias) {
    setSynced(initialAlias);
    setDraft(initialAlias);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps unmount flush timer aligned with the latest draft and commit handler
  useEffect(() => {
    draftRef.current = draft;
    lastCommittedRef.current = initialAlias;
    onCommitRef.current = onCommit;
  }, [draft, initialAlias, onCommit]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes pending debounce timer on unmount so remarks typed before tapping Back are persisted
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const trimmed = draftRef.current.trim();
      if (trimmed !== lastCommittedRef.current) {
        lastCommittedRef.current = trimmed;
        onCommitRef.current(trimmed);
      }
    },
    [],
  );

  const commit = (value = draft) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const trimmed = value.trim();
    if (trimmed !== lastCommittedRef.current) {
      lastCommittedRef.current = trimmed;
      onCommit(trimmed);
    }
  };

  const handleChangeText = (next: string) => {
    setDraft(next);
    draftRef.current = next;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      commit(next);
    }, 400);
  };

  return (
    <View className="flex-row items-center gap-2.5">
      <Text className="text-xs text-foreground-muted">
        <T>Remark</T>
      </Text>
      <AppTextInput
        value={draft}
        onChangeText={handleChangeText}
        onBlur={() => commit()}
        onEndEditing={() => commit()}
        onSubmitEditing={() => commit()}
        placeholder={placeholder}
        maxLength={80}
        returnKeyType="done"
        clearButtonMode="while-editing"
        accessibilityLabel={gt`Account remark for ${{ name: placeholder }}`}
        className="min-h-[36px] flex-1 rounded-xl border border-border-subtle/70 bg-subtle/60 px-3 py-1.5 text-sm text-foreground"
      />
    </View>
  );
}

export function UsageLimitCardDetailScreen({ route }: UsageLimitCardDetailScreenProps) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const saveLocalPreferences = useAtomCommand(
    saveMobilePreferences,
    "usage limits card detail preferences",
  );
  const { cardKey, environmentIds } = route.params;

  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));

  const { displayPreferences, patchDisplayPreferences } = useSyncedUsageLimitsDisplay(selected);
  const hiddenWindowKeys = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.hiddenUsageLimitWindows ?? [])
    : [];
  const legacyHiddenSet = new Set(hiddenWindowKeys);
  const includeAntigravityThirdParty =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.antigravityIncludeThirdPartyLimits === true;

  const pools = collectLimitPools(collectLimitAccounts(selected), now);
  const magpieGroups = collectMergedMagpieQuotaGroups(selected);
  const balances = collectMergedUsageLimitBalances(selected);

  const nativePool = pools.find((pool) => nativeUsageLimitCardKey(String(pool.driver)) === cardKey);
  const magpieGroup = magpieGroups.find((group) => magpieUsageLimitCardKey(group.key) === cardKey);
  const balanceEntry = balances.find((entry) => balanceUsageLimitCardKey(entry.key) === cardKey);

  const [revealedEmails, setRevealedEmails] = useState<Readonly<Record<string, boolean>>>({});

  const title = nativePool
    ? (providerClients.get(nativePool.driver)?.label ?? String(nativePool.driver))
    : magpieGroup
      ? magpieGroup.label
      : balanceEntry
        ? balanceEntry.entry.label
        : gt`Card settings`;

  const accounts: readonly MobileDetailAccount[] = nativePool
    ? nativePool.accounts.map((account) => ({
        key: nativeUsageAccountPreferenceKey(account),
        legacyKeys: nativeUsageAccountLegacyKeys(account),
        defaultLabel: sanitizeUsageAccountLabel(
          account.displayName?.trim() || account.email?.trim() || title,
        ),
        plan: account.plan,
        email: account.email,
        hueSeed: account.email ?? account.key,
        windows: account.limits.windows.map((window) => {
          const details =
            nativePool.driver === "cursor"
              ? cursorUsageWindowDetails(window.id, nativePool, m)
              : undefined;
          return {
            id: window.id,
            kind: window.kind,
            label: details?.label ?? window.label,
            usedPercent: window.usedPercent,
            resetsAt: window.resetsAt,
            windowDurationMins: window.windowDurationMins,
          };
        }),
        nativeAccount: account,
        environments:
          account.environments.length > 0
            ? account.environments.map((env) => env.label)
            : account.sourceLabel
              ? [account.sourceLabel]
              : undefined,
      }))
    : magpieGroup
      ? magpieGroup.accounts.map((account) => ({
          key: account.key,
          defaultLabel: sanitizeUsageAccountLabel(account.accountLabel ?? account.label),
          hueSeed: account.key,
          windows: account.windows.map((window) => ({
            id: window.id,
            kind: window.kind,
            label: window.label,
            usedPercent: window.usedPercent,
            resetsAt: window.resetsAt,
          })),
          environments: account.environments,
        }))
      : [];

  const cardPref = displayPreferences.cards?.[cardKey];
  const { ordered } = resolveUsageCardAccounts(accounts, cardPref);
  const isCardHidden = cardPref?.hidden === true;
  const maxVisibleAccounts = cardPref?.maxVisibleAccounts ?? null;

  const clearLegacyDriverWindows = () => {
    if (!nativePool) return;
    const prefix = `${String(nativePool.driver)}:`;
    if (hiddenWindowKeys.some((entry) => entry.startsWith(prefix))) {
      void saveLocalPreferences({
        hiddenUsageLimitWindows: hiddenWindowKeys.filter((entry) => !entry.startsWith(prefix)),
      });
    }
  };

  const commitCardPref = (next: UsageLimitsCardDisplayPreference) => {
    clearLegacyDriverWindows();
    patchDisplayPreferences({ cards: { [cardKey]: cleanCardDisplayPreference(next) } });
  };

  const toggleCardHidden = () => {
    const { hidden: _prev, ...rest } = cardPref ?? {};
    commitCardPref(isCardHidden ? rest : { ...rest, hidden: true });
    if (!isCardHidden && navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  const handleMoveAccount = (index: number, delta: -1 | 1) => {
    const nextOrder = moveUsageCardAccount(ordered, cardPref, index, delta);
    if (!nextOrder) return;
    commitCardPref({ ...cardPref, accountOrder: nextOrder });
  };

  const updateAccount = (
    accountKey: string,
    legacyKeys: readonly string[],
    currentPref: NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string] | undefined,
    updater: (
      current: NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string] | undefined,
    ) => NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string],
  ) => {
    const nextAccounts = { ...cardPref?.accounts };
    for (const legacy of legacyKeys) {
      if (legacy !== accountKey) {
        delete nextAccounts[legacy];
      }
    }
    nextAccounts[accountKey] = updater(nextAccounts[accountKey] ?? currentPref);
    commitCardPref({ ...cardPref, accounts: nextAccounts });
  };

  const toggleAccountMetric = (
    accountKey: string,
    legacyKeys: readonly string[],
    currentPref: NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string] | undefined,
    metricId: string,
    currentlyHidden: boolean,
  ) => {
    updateAccount(accountKey, legacyKeys, currentPref, (current) => {
      const next = new Set(current?.hiddenMetrics ?? []);
      if (currentlyHidden) next.delete(metricId);
      else next.add(metricId);
      return { ...current, hiddenMetrics: [...next] };
    });
  };

  const hasAntigravityThirdParty = Boolean(
    nativePool &&
    nativePool.driver === "antigravity" &&
    nativePool.windows.some(isAntigravityThirdPartyWindow) &&
    nativePool.windows.some((window) => !isAntigravityThirdPartyWindow(window)),
  );

  const countChoices: ReadonlyArray<number | null> =
    ordered.length <= 1
      ? []
      : [null, ...Array.from({ length: Math.min(ordered.length - 1, 3) }, (_, index) => index + 1)];

  return (
    <SettingsScreen
      title={title}
      actions={
        nativePool || magpieGroup || balanceEntry
          ? [
              {
                accessibilityLabel: isCardHidden ? gt`Show card` : gt`Hide card`,
                icon: isCardHidden ? "eye" : "eye.slash",
                onPress: toggleCardHidden,
              },
            ]
          : undefined
      }
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 p-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 28 }}
      >
        {!nativePool && !magpieGroup && !balanceEntry ? (
          <Text className="py-12 text-center text-base text-foreground-muted">
            <T>This quota card is no longer reporting on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="flex-row items-center gap-3 px-1">
              <UsageBrandIcon
                driver={nativePool ? String(nativePool.driver) : undefined}
                label={title}
                providerHint={balanceEntry?.entry.provider}
                size={22}
              />
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="text-lg font-t3-bold text-foreground">
                  {title}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  <T>Reorder accounts, set remarks, or choose visible quota lines.</T>
                </Text>
              </View>
            </View>

            {balanceEntry ? (
              <View className="gap-2 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card p-4">
                <View className="flex-row items-baseline justify-between gap-2">
                  <Text className="text-xs font-t3-medium text-foreground-muted">
                    <T>Current balance</T>
                  </Text>
                  <Text className="text-2xl font-t3-bold tabular-nums text-foreground">
                    {balanceEntry.entry.balance}
                  </Text>
                </View>
                {balanceEntry.entry.split && balanceEntry.entry.split.length > 0 ? (
                  <View className="gap-1.5 border-t border-border-subtle/50 pt-2">
                    {balanceEntry.entry.split.map((part) => (
                      <View
                        key={`${part.label}:${part.text}`}
                        className="flex-row justify-between gap-2"
                      >
                        <Text className="text-xs text-foreground-muted">{part.label}</Text>
                        <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                          {part.text}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {balanceEntry.environments.length > 0 ? (
                  <Text className="pt-1 text-[11px] text-foreground-tertiary">
                    <T>
                      Sources: <Var>{balanceEntry.environments.join(", ")}</Var>
                    </T>
                  </Text>
                ) : null}
              </View>
            ) : null}

            {countChoices.length > 0 ? (
              <View className="flex-row items-center justify-between gap-3 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card px-4 py-3">
                <Text className="text-sm font-t3-medium text-foreground">
                  <T>Shown accounts</T>
                </Text>
                <View className="flex-row gap-1 rounded-xl bg-subtle p-0.5">
                  {countChoices.map((choice) => {
                    const active = maxVisibleAccounts === choice;
                    return (
                      <Pressable
                        key={choice === null ? "all" : String(choice)}
                        accessibilityRole="button"
                        onPress={() => commitCardPref({ ...cardPref, maxVisibleAccounts: choice })}
                        className={`rounded-lg px-2.5 py-1.5 active:opacity-70 ${
                          active ? "bg-grouped-card" : ""
                        }`}
                      >
                        <Text
                          className={`text-xs font-t3-medium ${
                            active ? "text-foreground" : "text-foreground-muted"
                          }`}
                        >
                          {choice === null
                            ? gt`All (${{ count: ordered.length }})`
                            : gt`Top ${{ count: choice }}`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {hasAntigravityThirdParty ? (
              <View className="flex-row items-center justify-between gap-3 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card px-4 py-3">
                <Text className="flex-1 text-sm font-t3-medium text-foreground">
                  <T>Show Claude &amp; GPT limits</T>
                </Text>
                <ThemedSwitch
                  value={includeAntigravityThirdParty}
                  onValueChange={(value) =>
                    void saveLocalPreferences({ antigravityIncludeThirdPartyLimits: value })
                  }
                />
              </View>
            ) : null}

            {ordered.map((entry, index) => {
              const { account } = entry;
              const sortedWindows = sortAccountUsageWindows(
                account.windows,
                nativePool ? String(nativePool.driver) : undefined,
                { antigravityOwnModelsOnly: !includeAntigravityThirdParty },
              );
              const accountPref = entry.pref;
              const hiddenMetrics = new Set(accountPref?.hiddenMetrics ?? []);
              const hue = accountHue(account.hueSeed);
              const emailRevealed = revealedEmails[entry.key] === true;

              return (
                <View
                  key={entry.key}
                  className={`gap-3 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card p-4 ${
                    !entry.visible || entry.hiddenByCap ? "opacity-60" : ""
                  }`}
                >
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="min-w-0 flex-1 flex-row items-center gap-2">
                      <View
                        className="size-6 items-center justify-center rounded-full"
                        style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
                      >
                        <Text
                          className="text-[10px] font-t3-bold"
                          style={{ color: `hsl(${hue}, 45%, 28%)` }}
                        >
                          {labelInitials(entry.displayLabel)}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={1}
                        className="min-w-0 shrink text-sm font-t3-semibold text-foreground"
                      >
                        {entry.displayLabel}
                      </Text>
                      {account.plan ? (
                        <View className="rounded bg-subtle px-1.5 py-0.5">
                          <Text className="text-[10px] text-foreground-muted">{account.plan}</Text>
                        </View>
                      ) : null}
                    </View>

                    <View className="flex-row items-center gap-1.5">
                      {ordered.length > 1 ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Move ${{ name: entry.displayLabel }} up`}
                            disabled={index === 0}
                            hitSlop={6}
                            onPress={() => handleMoveAccount(index, -1)}
                            className="size-7 items-center justify-center rounded-full bg-subtle active:opacity-60 disabled:opacity-35"
                          >
                            <SymbolView
                              name="arrow.up"
                              size={12}
                              tintColorClassName="accent-foreground-muted"
                              type="monochrome"
                              weight="semibold"
                            />
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Move ${{ name: entry.displayLabel }} down`}
                            disabled={index === ordered.length - 1}
                            hitSlop={6}
                            onPress={() => handleMoveAccount(index, 1)}
                            className="size-7 items-center justify-center rounded-full bg-subtle active:opacity-60 disabled:opacity-35"
                          >
                            <SymbolView
                              name="arrow.down"
                              size={12}
                              tintColorClassName="accent-foreground-muted"
                              type="monochrome"
                              weight="semibold"
                            />
                          </Pressable>
                        </>
                      ) : null}
                      <ThemedSwitch
                        value={entry.visible}
                        onValueChange={(visible) =>
                          updateAccount(entry.key, entry.legacyKeys, entry.pref, (current) => {
                            const { hidden: _prev, ...rest } = current ?? {};
                            return visible ? rest : { ...rest, hidden: true };
                          })
                        }
                      />
                    </View>
                  </View>

                  <AliasInputField
                    initialAlias={entry.alias}
                    placeholder={entry.sanitizedDefaultLabel}
                    onCommit={(nextAlias) =>
                      updateAccount(entry.key, entry.legacyKeys, entry.pref, (current) => {
                        const { alias: _prev, ...rest } = current ?? {};
                        return nextAlias ? { ...rest, alias: nextAlias } : rest;
                      })
                    }
                  />

                  {sortedWindows.length > 0 ? (
                    <View className="gap-1.5">
                      <Text className="text-[11px] text-foreground-muted">
                        <T>Visible quota lines</T>
                      </Text>
                      <View className="flex-row flex-wrap gap-1.5">
                        {sortedWindows.map((window) => {
                          const driverKey = nativePool ? String(nativePool.driver) : undefined;
                          const legacyHidden =
                            driverKey !== undefined &&
                            (legacyHiddenSet.has(`${driverKey}:${window.id}`) ||
                              (driverKey === "codex" &&
                                legacyHiddenSet.has(`${driverKey}:${window.kind}`)));
                          const hidden =
                            hiddenMetrics.has(window.id) ||
                            hiddenMetrics.has(window.kind) ||
                            legacyHidden;
                          const pct = remainingPercent(window);
                          const reset = resetLabels(window, now, m)?.compact;
                          return (
                            <Pressable
                              key={window.id}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: !hidden }}
                              onPress={() =>
                                toggleAccountMetric(
                                  entry.key,
                                  entry.legacyKeys,
                                  entry.pref,
                                  window.id,
                                  hidden,
                                )
                              }
                              className={`flex-row items-center gap-1.5 rounded-xl border px-2.5 py-1.5 active:opacity-70 ${
                                hidden
                                  ? "border-border-subtle/70 bg-transparent"
                                  : "border-foreground/25 bg-subtle-strong"
                              }`}
                            >
                              <SymbolView
                                name={hidden ? "plus" : "checkmark"}
                                size={10}
                                tintColorClassName={
                                  hidden ? "accent-foreground-muted" : "accent-foreground"
                                }
                                type="monochrome"
                                weight="semibold"
                              />
                              <Text
                                className={`text-xs font-t3-medium ${
                                  hidden ? "text-foreground-muted" : "text-foreground"
                                }`}
                              >
                                {window.label}
                              </Text>
                              <Text className="text-xs tabular-nums text-foreground-muted">
                                {pct}%{reset ? ` · ${reset}` : ""}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  ) : null}

                  {account.email ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        setRevealedEmails((prev) => ({ ...prev, [entry.key]: !emailRevealed }))
                      }
                      className="pt-0.5 active:opacity-70"
                    >
                      <Text className="text-xs text-foreground-muted">
                        {emailRevealed ? account.email : "••••••@••••••"}
                      </Text>
                    </Pressable>
                  ) : null}

                  {account.environments && account.environments.length > 0 ? (
                    <Text className="text-[11px] text-foreground-tertiary">
                      <T>
                        Sources: <Var>{account.environments.join(", ")}</Var>
                      </T>
                    </Text>
                  ) : null}

                  {account.nativeAccount?.redeem && account.nativeAccount.limits.resetCredits ? (
                    <View className="border-t border-border-subtle/50 pt-2.5">
                      <ResetCredits
                        key={account.nativeAccount.key}
                        environmentId={account.nativeAccount.redeem.environmentId}
                        input={account.nativeAccount.redeem.input}
                        credits={account.nativeAccount.limits.resetCredits}
                        now={now}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })}

            <View className="flex-row items-center justify-between gap-2 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card px-4 py-3">
              <Pressable
                accessibilityRole="button"
                onPress={toggleCardHidden}
                className={`flex-row items-center gap-1.5 rounded-xl px-3 py-2 active:opacity-70 ${
                  isCardHidden ? "bg-subtle" : "border border-danger-border/60 bg-danger"
                }`}
              >
                <SymbolView
                  name={isCardHidden ? "eye" : "eye.slash"}
                  size={13}
                  tintColorClassName={
                    isCardHidden ? "accent-foreground" : "accent-danger-foreground"
                  }
                  type="monochrome"
                />
                <Text
                  className={`text-xs font-t3-semibold ${
                    isCardHidden ? "text-foreground" : "text-danger-foreground"
                  }`}
                >
                  {isCardHidden ? <T>Show card</T> : <T>Hide card</T>}
                </Text>
              </Pressable>

              {cardPref ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    clearLegacyDriverWindows();
                    patchDisplayPreferences({ cards: { [cardKey]: null } });
                  }}
                  className="flex-row items-center gap-1.5 rounded-xl bg-subtle px-3 py-2 active:opacity-70"
                >
                  <SymbolView
                    name="arrow.clockwise"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-medium text-foreground-muted">
                    <T>Reset defaults</T>
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
