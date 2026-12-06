/** Below this a radio's battery is shown as low and the phone is alerted once. */
export const LOW_BATTERY_PERCENT = 20;
/** After a low-battery alert, the battery must climb back to this before it can alert again. */
const LOW_BATTERY_RESET_PERCENT = 25;

export interface BatteryReading {
  /** 0–100, above 100 when on external power, null when the radio cannot measure it. */
  percent: number | null;
  voltage: number | null;
  at: number;
}

/** Meshtastic reports a level above 100 when the radio runs on USB or other external power. */
export function isPluggedIn(reading: BatteryReading | undefined): boolean {
  return reading?.percent != null && reading.percent > 100;
}

export function isLowBattery(reading: BatteryReading | undefined): boolean {
  return reading?.percent != null && !isPluggedIn(reading) && reading.percent < LOW_BATTERY_PERCENT;
}

/** "🔋 82%", "🔌 Plugged in" or "Battery unknown"; null before any report. */
export function batteryLabel(reading: BatteryReading | undefined): string | null {
  if (!reading) return null;
  if (reading.percent == null) return "Battery unknown";
  if (isPluggedIn(reading)) return "🔌 Plugged in";
  return `🔋 ${Math.round(reading.percent)}%`;
}

/**
 * Whether to alert for this reading, and whether the radio now counts as already alerted.
 * Alerts once when the battery drops below LOW_BATTERY_PERCENT, then not again until it is
 * charged back to LOW_BATTERY_RESET_PERCENT or plugged in, so a level that wobbles around 20%
 * does not alert over and over.
 */
export function lowBatteryAlert(reading: BatteryReading | undefined, alerted: boolean): { alert: boolean; alerted: boolean } {
  if (isLowBattery(reading)) return { alert: !alerted, alerted: true };
  const recovered = isPluggedIn(reading) || (reading?.percent != null && reading.percent >= LOW_BATTERY_RESET_PERCENT);
  return { alert: false, alerted: alerted && !recovered };
}
