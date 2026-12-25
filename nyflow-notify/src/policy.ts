/** How alarms repeat, wait and give up. One place, so tests can shorten the waits. */
export interface NotifyPolicy {
  /** The gap between reminders grows up to this many seconds. */
  readonly reminderMaxSec: number;
  /** Percentage points above the last value people were told about: say so at once, even if acknowledged. */
  readonly worsenBy: number;
  /** Minutes after the target time during which the morning brief may still go out. */
  readonly briefUntilMin: number;
  /** Minutes after the target time to wait for fresh numbers before sending what there is. */
  readonly briefWaitMin: number;
  readonly maxAttempts: number;
  readonly maxBackoffSec: number;
  /** "short" and "action" are drafts: the units that receive them have not approved the wording. */
  readonly textStyle: "current" | "short" | "action";
}

export const DEFAULT_POLICY: NotifyPolicy = {
  reminderMaxSec: 4 * 3600,
  worsenBy: 5,
  briefUntilMin: 4 * 60,
  briefWaitMin: 30,
  maxAttempts: 60,
  maxBackoffSec: 120,
  textStyle: "current",
};

/** Is another message due for an alarm that is still open? */
export function reminderDue(args: {
  readonly policy: NotifyPolicy;
  readonly acknowledged: boolean;
  readonly cooldownSec: number;
  readonly nowMs: number;
  readonly openedMs: number;
  readonly lastNotifiedMs: number;
  readonly unit: string;
  readonly value: number;
  readonly lastNotifiedValue: number | null;
}): "time" | "worse" | null {
  const { policy } = args;
  if (args.unit === "%" && args.lastNotifiedValue !== null && args.value >= args.lastNotifiedValue + policy.worsenBy) return "worse";
  if (args.acknowledged || args.cooldownSec <= 0) return null;
  const waited = (args.nowMs - args.lastNotifiedMs) / 1000;
  const soFar = (args.lastNotifiedMs - args.openedMs) / 1000;
  const gap = Math.min(Math.max(args.cooldownSec, soFar), Math.max(args.cooldownSec, policy.reminderMaxSec));
  return waited >= gap ? "time" : null;
}
