import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { batteryLabel, isLowBattery, lowBatteryAlert, type BatteryReading } from "./battery.ts";

const at = (percent: number | null): BatteryReading => ({ percent, voltage: null, at: 0 });

describe("battery", () => {
  it("labels a level, external power, and a radio that cannot measure", () => {
    assert.equal(batteryLabel(undefined), null);
    assert.equal(batteryLabel(at(82)), "🔋 82%");
    assert.equal(batteryLabel(at(101)), "🔌 Plugged in");
    assert.equal(batteryLabel(at(null)), "Battery unknown");
  });

  it("counts below 20% as low, but not external power or unknown", () => {
    assert.equal(isLowBattery(at(19)), true);
    assert.equal(isLowBattery(at(20)), false);
    assert.equal(isLowBattery(at(101)), false);
    assert.equal(isLowBattery(at(null)), false);
  });

  it("alerts once per drop and re-arms only after charging back to 25%", () => {
    let alerted = false;
    const alerts: boolean[] = [];
    for (const percent of [30, 19, 18, 21, 19, 24, 25, 19]) {
      const next = lowBatteryAlert(at(percent), alerted);
      alerts.push(next.alert);
      alerted = next.alerted;
    }
    assert.deepEqual(alerts, [false, true, false, false, false, false, false, true]);
  });

  it("re-arms when the radio is plugged in", () => {
    const low = lowBatteryAlert(at(10), false);
    const plugged = lowBatteryAlert(at(101), low.alerted);
    assert.equal(plugged.alerted, false);
    assert.equal(lowBatteryAlert(at(10), plugged.alerted).alert, true);
  });
});
