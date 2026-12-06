import { Config } from "@meshtastic/protobufs";
import { Protobuf } from "@meshtastic/core";

export const regions = [
  ["US", "United States"], ["EU_868", "Europe · 868 MHz"], ["EU_433", "Europe · 433 MHz"],
  ["ANZ", "Australia / New Zealand"], ["JP", "Japan"],
] as const;
export const presets = [
  ["LONG_TURBO", "Long Turbo"], ["LONG_FAST", "Long Fast"], ["LONG_MODERATE", "Long Moderate"], ["MEDIUM_FAST", "Medium Fast"],
] as const;

type Region = typeof regions[number][0];
type Preset = typeof presets[number][0];

export function presetsForRegion(region: Region | "") {
  return presets.filter(([preset]) => region === "US" ? preset === "LONG_TURBO" || preset === "LONG_FAST" : preset !== "LONG_TURBO");
}

export interface MeshProfile {
  channel: string;
  key: number[];
  region: Region;
  preset: Preset;
}

export interface RadioSetup {
  name: string;
  shortName: string;
  profile: MeshProfile;
}

export function validProfile(profile: MeshProfile): boolean {
  return /^[A-Za-z0-9_-]{1,11}$/.test(profile.channel) &&
    regions.some(([region]) => region === profile.region && region in Protobuf.Config.Config_LoRaConfig_RegionCode) &&
    presetsForRegion(profile.region).some(([preset]) => preset === profile.preset) &&
    Array.isArray(profile.key) && profile.key.length === 32 &&
    profile.key.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
}

/** A radio's name: 1–39 bytes, and a short name of 1–4 letters or digits. */
export function validateName(name: string, shortName: string): void {
  const length = new TextEncoder().encode(name).length;
  if (!name.trim() || length > 39 || !/^[A-Za-z0-9]{1,4}$/.test(shortName)) {
    throw new Error("Enter a radio name of up to 39 bytes and a 1–4 character short name using letters or digits.");
  }
}

export function validateSetup(setup: RadioSetup): void {
  validateName(setup.name, setup.shortName);
  if (!validProfile(setup.profile)) throw new Error("Choose a valid group channel, region and radio preset.");
}

export const GPS_UPDATE_SECONDS = 30;
export const GPS_BROADCAST_SECONDS = 120;
/**
 * How many times another radio may relay a message on its way. Each radio uses its own setting
 * for what it sends, so every radio needs group setup applied for this to take effect.
 */
export const HOP_LIMIT = 1;
/**
 * How often each radio sends its battery level over LoRa. The report goes out with or without a
 * GPS fix, so it also keeps a radio counted as heard while it is indoors.
 */
export const BATTERY_REPORT_SECONDS = 120;
export const SMART_DISTANCE_METERS = 20;
export const SMART_INTERVAL_SECONDS = 30;

export interface RadioSettings {
  name: string;
  shortName: string;
  channel: string;
  key: number[];
  region: number;
  preset: number;
  positionInterval: number;
  gpsUpdateInterval: number;
  gpsMode: number;
  fixedPosition: boolean;
  smartPosition: boolean;
  precision: number;
  frequencySlot: number;
  usesPreset: boolean;
  hopLimit: number;
  /** Whether the radio sends its battery level over LoRa, and how often (seconds). */
  batteryReports: boolean;
  batteryInterval: number;
}

export function matchesSetup(settings: RadioSettings, setup: RadioSetup): boolean {
  return matchesGroup(settings, setup) &&
    settings.batteryReports && settings.batteryInterval === BATTERY_REPORT_SECONDS;
}

/** The group's channel, key, radio and GPS settings, without the battery reports. */
function matchesGroup(settings: RadioSettings, setup: RadioSetup): boolean {
  const { profile } = setup;
  return settings.name === setup.name.trim() && settings.shortName === setup.shortName &&
    settings.channel === profile.channel && settings.key.length === profile.key.length &&
    settings.key.every((byte, index) => byte === profile.key[index]) &&
    settings.region === Protobuf.Config.Config_LoRaConfig_RegionCode[profile.region] &&
    settings.preset === Config.Config_LoRaConfig_ModemPreset[profile.preset] &&
    settings.positionInterval === GPS_BROADCAST_SECONDS && settings.precision === 32 &&
    settings.gpsMode === Config.Config_PositionConfig_GpsMode.ENABLED && !settings.fixedPosition &&
    settings.gpsUpdateInterval === GPS_UPDATE_SECONDS && settings.smartPosition &&
    settings.usesPreset && settings.frequencySlot === 0 && settings.hopLimit === HOP_LIMIT;
}

export function readConfiguredProfile(settings: RadioSettings): MeshProfile | null {
  const region = regions.find(([value]) => Protobuf.Config.Config_LoRaConfig_RegionCode[value] === settings.region)?.[0];
  const preset = presets.find(([value]) => Config.Config_LoRaConfig_ModemPreset[value] === settings.preset)?.[0];
  if (!region || !preset) return null;
  const profile = { channel: settings.channel, key: settings.key, region, preset };
  // A radio set up before battery reports were added still holds the group's channel and key.
  return validProfile(profile) && matchesGroup(settings, { ...settings, profile }) ? profile : null;
}
