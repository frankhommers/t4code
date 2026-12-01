import type { ProviderDriverKind, UsageLimitsCardDisplayPreference } from "@t3tools/contracts";
import {
  cleanCardDisplayPreference,
  moveUsageCardAccount,
  resolveUsageCardAccounts,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import { remainingPercent, type LimitAccount } from "@t3tools/shared/usageLimits";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  EyeOffIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { ResetCredits } from "./UsageLimits";
import { UsageBrandIcon } from "./UsageBrandIcon";

export interface DetailWindowItem {
  readonly id: string;
  readonly kind: "session" | "weekly" | "monthly" | "other";
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
  readonly windowDurationMins?: number | undefined;
}

export interface DetailAccountItem {
  readonly key: string;
  readonly legacyKeys?: readonly string[] | undefined;
  readonly defaultLabel: string;
  readonly rawLabel?: string | undefined;
  readonly plan?: string | undefined;
  readonly email?: string | undefined;
  readonly accentHueSeed: string;
  readonly windows: readonly DetailWindowItem[];
  readonly nativeAccount?: LimitAccount | undefined;
}

export interface UsageLimitCardDetailTarget {
  readonly cardKey: string;
  readonly title: string;
  readonly driver?: ProviderDriverKind | undefined;
  readonly providerHint?: string | undefined;
  readonly accounts: readonly DetailAccountItem[];
  readonly isBalanceCard?: boolean | undefined;
  readonly balanceText?: string | undefined;
  readonly environments?: readonly string[] | undefined;
}

function accountHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function accountInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  if (trimmed.includes("@")) {
    const [local = "", domain = ""] = trimmed.split("@");
    return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
  }
  const ascii = trimmed.replace(/[^A-Za-z0-9]/g, "");
  if (ascii.length >= 2 && /^[\x00-\x7F\s._-]+$/.test(trimmed)) {
    return ascii.slice(0, 2).toUpperCase();
  }
  return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

function AliasInputRow({
  accountKey,
  initialAlias,
  placeholder,
  onCommit,
}: {
  readonly accountKey: string;
  readonly initialAlias: string;
  readonly placeholder: string;
  readonly onCommit: (nextAlias: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(initialAlias);
  const [syncedValue, setSyncedValue] = useState(initialAlias);
  if (syncedValue !== initialAlias) {
    setSyncedValue(initialAlias);
    setDraft(initialAlias);
  }

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== initialAlias) {
      onCommit(trimmed);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <label
        htmlFor={`usage-alias-${accountKey}`}
        className="shrink-0 text-xs text-muted-foreground"
      >
        <T>Remark</T>
      </label>
      <Input
        id={`usage-alias-${accountKey}`}
        size="sm"
        value={draft}
        placeholder={placeholder}
        maxLength={80}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          }
        }}
        aria-label={gt("Account remark for {name}", { name: placeholder })}
      />
    </div>
  );
}

export function UsageLimitCardDetailDialog({
  target,
  cardPref,
  legacyHiddenWindowKeys,
  now,
  onOpenChange,
  onUpdateCardPref,
  onResetCardPref,
}: {
  readonly target: UsageLimitCardDetailTarget | null;
  readonly cardPref: UsageLimitsCardDisplayPreference | undefined;
  readonly legacyHiddenWindowKeys?: ReadonlySet<string> | undefined;
  readonly now: number;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUpdateCardPref: (
    cardKey: string,
    next: UsageLimitsCardDisplayPreference | null,
  ) => void;
  readonly onResetCardPref: (cardKey: string) => void;
}) {
  const gt = useGT();
  if (!target) return null;

  const { ordered } = resolveUsageCardAccounts(target.accounts, cardPref);
  const isCardHidden = cardPref?.hidden === true;
  const maxVisibleAccounts = cardPref?.maxVisibleAccounts ?? null;

  const commitCardPref = (next: UsageLimitsCardDisplayPreference) => {
    onUpdateCardPref(target.cardKey, cleanCardDisplayPreference(next));
  };

  const setCardHidden = (hidden: boolean) => {
    const { hidden: _prev, ...rest } = cardPref ?? {};
    commitCardPref(hidden ? { ...rest, hidden: true } : rest);
  };

  const setMaxVisible = (max: number | null) => {
    commitCardPref({ ...cardPref, maxVisibleAccounts: max });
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
    const accounts = { ...cardPref?.accounts };
    for (const legacy of legacyKeys) {
      if (legacy !== accountKey) {
        delete accounts[legacy];
      }
    }
    accounts[accountKey] = updater(accounts[accountKey] ?? currentPref);
    commitCardPref({ ...cardPref, accounts });
  };

  const toggleAccountVisible = (
    accountKey: string,
    legacyKeys: readonly string[],
    currentPref: NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string] | undefined,
    visible: boolean,
  ) => {
    updateAccount(accountKey, legacyKeys, currentPref, (current) => {
      const { hidden: _prev, ...rest } = current ?? {};
      return visible ? rest : { ...rest, hidden: true };
    });
  };

  const setAccountAlias = (
    accountKey: string,
    legacyKeys: readonly string[],
    currentPref: NonNullable<UsageLimitsCardDisplayPreference["accounts"]>[string] | undefined,
    alias: string,
  ) => {
    updateAccount(accountKey, legacyKeys, currentPref, (current) => {
      const { alias: _prev, ...rest } = current ?? {};
      return alias ? { ...rest, alias } : rest;
    });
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
      return {
        ...current,
        hiddenMetrics: [...next],
      };
    });
  };

  const countChoices: ReadonlyArray<number | null> =
    ordered.length <= 1
      ? []
      : [null, ...Array.from({ length: Math.min(ordered.length - 1, 3) }, (_, index) => index + 1)];

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <UsageBrandIcon
                driver={target.driver}
                label={target.title}
                providerHint={target.providerHint}
                size="md"
              />
              <span className="truncate">{target.title}</span>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Reorder accounts, set remarks, choose visible quota lines, or hide this card. Changes
              sync across devices.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {target.isBalanceCard && target.balanceText ? (
              <div className="flex items-baseline justify-between gap-3 rounded-lg border border-border/60 bg-card/40 px-3.5 py-2.5">
                <span className="text-xs text-muted-foreground">
                  <T>Current balance</T>
                </span>
                <span className="text-base font-semibold text-foreground tabular-nums">
                  {target.balanceText}
                </span>
              </div>
            ) : null}

            {countChoices.length > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  <T>Shown accounts</T>
                </span>
                <div className="inline-flex rounded-lg border border-border/60 bg-muted/40 p-0.5">
                  {countChoices.map((choice) => {
                    const active = maxVisibleAccounts === choice;
                    return (
                      <Button
                        key={choice === null ? "all" : String(choice)}
                        type="button"
                        size="xs"
                        variant={active ? "secondary" : "ghost"}
                        onClick={() => setMaxVisible(choice)}
                      >
                        {choice === null
                          ? gt("All ({count})", { count: ordered.length })
                          : gt("Top {count}", { count: choice })}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {ordered.length > 0 ? (
              <div className="space-y-2.5">
                {ordered.map((entry, index) => {
                  const { account } = entry;
                  const sortedWindows = sortAccountUsageWindows(account.windows, target.driver);
                  const accountPref = entry.pref;
                  const hiddenMetrics = new Set(accountPref?.hiddenMetrics ?? []);
                  const hue = accountHue(account.accentHueSeed);

                  return (
                    <div
                      key={entry.key}
                      className={cn(
                        "space-y-2.5 rounded-xl border border-border/60 bg-card/40 p-3",
                        (!entry.visible || entry.hiddenByCap) && "opacity-60",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-3xs font-semibold"
                            style={{
                              backgroundColor: `hsl(${hue}, 45%, 85%)`,
                              color: `hsl(${hue}, 45%, 26%)`,
                            }}
                            aria-hidden="true"
                          >
                            {accountInitials(entry.displayLabel)}
                          </span>
                          <span className="truncate text-xs font-medium text-foreground">
                            {entry.displayLabel}
                          </span>
                          {account.plan ? (
                            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                              {account.plan}
                            </span>
                          ) : null}
                          {entry.hiddenByCap ? (
                            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                              <T>Capped</T>
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {ordered.length > 1 ? (
                            <>
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={index === 0}
                                onClick={() => handleMoveAccount(index, -1)}
                                aria-label={gt("Move {name} up", { name: entry.displayLabel })}
                              >
                                <ArrowUpIcon className="size-3.5" aria-hidden="true" />
                              </Button>
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={index === ordered.length - 1}
                                onClick={() => handleMoveAccount(index, 1)}
                                aria-label={gt("Move {name} down", { name: entry.displayLabel })}
                              >
                                <ArrowDownIcon className="size-3.5" aria-hidden="true" />
                              </Button>
                            </>
                          ) : null}
                          <Switch
                            checked={entry.visible}
                            onCheckedChange={(checked) =>
                              toggleAccountVisible(entry.key, entry.legacyKeys, entry.pref, checked)
                            }
                            aria-label={gt("Show {name}", { name: entry.displayLabel })}
                          />
                        </div>
                      </div>

                      <AliasInputRow
                        accountKey={entry.key}
                        initialAlias={entry.alias}
                        placeholder={entry.sanitizedDefaultLabel}
                        onCommit={(nextAlias) =>
                          setAccountAlias(entry.key, entry.legacyKeys, entry.pref, nextAlias)
                        }
                      />

                      {sortedWindows.length > 0 ? (
                        <div className="space-y-1.5">
                          <span className="block text-2xs text-muted-foreground">
                            <T>Visible quota lines</T>
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {sortedWindows.map((window) => {
                              const legacyHidden =
                                target.driver !== undefined &&
                                legacyHiddenWindowKeys !== undefined &&
                                (legacyHiddenWindowKeys.has(`${target.driver}:${window.id}`) ||
                                  (target.driver === "codex" &&
                                    legacyHiddenWindowKeys.has(`${target.driver}:${window.kind}`)));
                              const hidden =
                                hiddenMetrics.has(window.id) ||
                                hiddenMetrics.has(window.kind) ||
                                legacyHidden;
                              const pct = remainingPercent(window);
                              return (
                                <Button
                                  key={window.id}
                                  type="button"
                                  size="xs"
                                  variant={hidden ? "ghost-muted" : "secondary"}
                                  onClick={() =>
                                    toggleAccountMetric(
                                      entry.key,
                                      entry.legacyKeys,
                                      entry.pref,
                                      window.id,
                                      hidden,
                                    )
                                  }
                                >
                                  {hidden ? (
                                    <PlusIcon className="size-3" aria-hidden="true" />
                                  ) : (
                                    <CheckIcon className="size-3" aria-hidden="true" />
                                  )}
                                  <span>{window.label}</span>
                                  <span className="opacity-70 tabular-nums">{pct}%</span>
                                </Button>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}

                      {account.nativeAccount?.redeem &&
                      account.nativeAccount.limits.resetCredits ? (
                        <div className="border-t border-border/40 pt-2">
                          <ResetCredits
                            environmentId={account.nativeAccount.redeem.environmentId}
                            input={account.nativeAccount.redeem.input}
                            credits={account.nativeAccount.limits.resetCredits}
                            now={now}
                          />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {target.environments && target.environments.length > 0 ? (
              <p className="text-2xs text-muted-foreground">
                <T>
                  Sources: <Var>{target.environments.join(", ")}</Var>
                </T>
              </p>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter variant="bare">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={isCardHidden ? "secondary" : "ghost"}
                onClick={() => {
                  setCardHidden(!isCardHidden);
                  if (!isCardHidden) {
                    onOpenChange(false);
                  }
                }}
              >
                <EyeOffIcon className="size-3.5" aria-hidden="true" />
                {isCardHidden ? <T>Show card</T> : <T>Hide card</T>}
              </Button>
              {cardPref ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => onResetCardPref(target.cardKey)}
                >
                  <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                  <T>Reset defaults</T>
                </Button>
              ) : null}
            </div>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
              <T>Done</T>
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
