import { BLE_NAME_PREFIX } from "./uuids";
import { matchesSetup, type MeshProfile, type RadioSettings, type RadioSetup } from "../meshtastic/setup";
import { createTransport } from "./create-transport";
import { NativeBleTransport } from "./native-transport";
import type { BlePeer, BleTransport } from "./transport";

/** How long to wait for a radio to send its settings after connecting. */
const READ_TIMEOUT_MS = 25_000;
/** After writing, the radio restarts. First try to reach it again after this long... */
const FIRST_TRY_MS = 3_000;
/** ...then every this long while it is still restarting... */
const RETRY_MS = 2_000;
/** ...and give up this long after the write. */
const GIVE_UP_MS = 60_000;

export type OtherSetupStep = "connecting" | "applying" | "restarting" | "checking";

export interface SetupTiming {
  makeTransport?: () => BleTransport;
  firstTryMs?: number;
  retryMs?: number;
  giveUpMs?: number;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write the group setup to a radio that is not the connected one, over a short second Bluetooth
 * connection, so the connected radio stays connected. Lets go once written; the radio restarts.
 */
export async function applyToRadio(
  peer: BlePeer,
  setup: RadioSetup,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming = {},
): Promise<{ nodeId: number }> {
  const makeTransport = options.makeTransport ?? (() => createTransport("beacon"));
  onStep("connecting");
  const radio = await openRadio(peer, makeTransport);
  try {
    onStep("applying");
    if (!radio.transport.applySetup) throw new Error("This phone cannot change radio settings.");
    await radio.transport.applySetup(setup);
    return { nodeId: radio.nodeId()! };
  } finally {
    radio.close();
  }
}

/**
 * After applyToRadio, connect again as soon as the radio is back from its restart and check that
 * it now has the setup. Tries shortly after the write and keeps retrying, instead of waiting a
 * fixed time, so a radio is checked as soon as it is ready.
 */
export async function confirmRadio(
  peer: BlePeer,
  setup: RadioSetup,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming = {},
): Promise<{ nodeId: number; confirmed: boolean }> {
  return afterRestart(peer, onStep, options, (settings, nodeId) =>
    // Setting the first region can give the radio a new node number, so use the one read now.
    ({ nodeId, confirmed: settings != null && matchesSetup(settings, setup) }));
}

/** Reconnect once the radio is back from a restart, and read it. Retries until GIVE_UP_MS. */
async function afterRestart<T>(
  peer: BlePeer,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming,
  read: (settings: RadioSettings | null, nodeId: number) => T,
): Promise<T> {
  const makeTransport = options.makeTransport ?? (() => createTransport("beacon"));
  const giveUpAt = Date.now() + (options.giveUpMs ?? GIVE_UP_MS);
  onStep("restarting");
  await wait(options.firstTryMs ?? FIRST_TRY_MS);
  for (;;) {
    try {
      const radio = await openRadio(peer, makeTransport);
      onStep("checking");
      try {
        return read(radio.settings(), radio.nodeId()!);
      } finally {
        radio.close();
      }
    } catch (error) {
      if (Date.now() + (options.retryMs ?? RETRY_MS) > giveUpAt) {
        const detail = error instanceof Error ? ` (${error.message})` : "";
        throw new Error(`The settings were sent, but the radio did not come back after restarting. Check it is on and near the phone${detail}.`);
      }
      onStep("restarting");
      await wait(options.retryMs ?? RETRY_MS);
    }
  }
}

/**
 * Rename a radio that is not the connected one, over a short second Bluetooth connection, and
 * check the new name after it restarts. Refuses if the radio reached is not `nodeId`.
 */
export async function renameOtherRadio(
  peer: BlePeer,
  nodeId: number,
  name: string,
  shortName: string,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming = {},
): Promise<{ confirmed: boolean }> {
  const makeTransport = options.makeTransport ?? (() => createTransport("beacon"));
  onStep("connecting");
  const radio = await openRadio(peer, makeTransport);
  try {
    if (radio.nodeId() !== nodeId) {
      throw new Error(`${peer.name} is a different radio (${hexId(radio.nodeId()!)}), not ${hexId(nodeId)}.`);
    }
    onStep("applying");
    if (!radio.transport.rename) throw new Error("This phone cannot change radio settings.");
    await radio.transport.rename(name, shortName);
  } finally {
    radio.close();
  }
  return afterRestart(peer, onStep, options, (settings) => ({
    confirmed: settings != null && settings.name === name.trim() && settings.shortName === shortName,
  }));
}

/**
 * Give a radio already in the group new group settings, keeping its own name. Refuses if the
 * radio reached is not `nodeId`. Returns the setup written, for confirmRadio after it restarts.
 */
export async function applyProfileToRadio(
  peer: BlePeer,
  nodeId: number,
  profile: MeshProfile,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming = {},
): Promise<RadioSetup> {
  const makeTransport = options.makeTransport ?? (() => createTransport("beacon"));
  onStep("connecting");
  const radio = await openRadio(peer, makeTransport);
  try {
    if (radio.nodeId() !== nodeId) {
      throw new Error(`${peer.name} is a different radio (${hexId(radio.nodeId()!)}), not ${hexId(nodeId)}.`);
    }
    const current = radio.settings();
    const hex = (nodeId >>> 0).toString(16).padStart(8, "0");
    const setup: RadioSetup = {
      profile,
      name: current?.name?.trim() || `Radio ${hex}`,
      shortName: /^[A-Za-z0-9]{1,4}$/.test(current?.shortName ?? "") ? current!.shortName : hex.slice(-4),
    };
    onStep("applying");
    if (!radio.transport.applySetup) throw new Error("This phone cannot change radio settings.");
    await radio.transport.applySetup(setup);
    return setup;
  } finally {
    radio.close();
  }
}

/**
 * The nearby radio that is probably `nodeId`. A radio's Bluetooth name ends in the last 4 hex
 * digits of its node number ("ANA_a688", "Meshtastic_a688"); renameOtherRadio checks the
 * number after connecting, since two radios can share those digits.
 */
export function peerForNode(peers: BlePeer[], nodeId: number): BlePeer | undefined {
  const suffix = `_${(nodeId & 0xffff).toString(16).padStart(4, "0")}`;
  return peers.find((peer) => peer.name.toLowerCase().endsWith(suffix));
}

const hexId = (id: number) => `!${(id >>> 0).toString(16).padStart(8, "0")}`;

/** Set up one radio and check it: applyToRadio, then confirmRadio. */
export async function setUpOtherRadio(
  peer: BlePeer,
  setup: RadioSetup,
  onStep: (step: OtherSetupStep) => void,
  options: SetupTiming = {},
): Promise<{ nodeId: number; confirmed: boolean }> {
  const applied = await applyToRadio(peer, setup, onStep, options);
  const checked = await confirmRadio(peer, setup, onStep, options);
  return { nodeId: checked.nodeId ?? applied.nodeId, confirmed: checked.confirmed };
}

/**
 * Set up several radios with their restarts overlapping: write to one radio at a time, and while
 * it restarts and is checked, start on the next. Only one radio is written to at once, so
 * Bluetooth pairing prompts still come one by one. Resolves once every radio is done or failed.
 */
export async function setUpRadiosInTurn<T>(
  items: T[],
  apply: (item: T) => Promise<boolean>,
  confirm: (item: T) => Promise<void>,
): Promise<void> {
  const checks: Promise<void>[] = [];
  for (const item of items) {
    // A failed or skipped write is not checked; the next radio starts straight away.
    if (await apply(item)) checks.push(confirm(item));
  }
  await Promise.allSettled(checks);
}

/** Connect to one radio without making it the remembered radio, and wait for its settings. */
async function openRadio(peer: BlePeer, makeTransport: () => BleTransport) {
  const transport: BleTransport = makeTransport();
  if (transport instanceof NativeBleTransport) transport.remembers = false;
  let settings: RadioSettings | null = null;
  let nodeId: number | null = null;
  const unsubscribe = transport.subscribe((event) => {
    if (event.type === "radio-ready") settings = event.settings;
    if (event.type === "my-node") nodeId = event.id;
  });
  const close = () => {
    unsubscribe();
    void transport.disconnect().catch(() => undefined);
  };
  try {
    await transport.connect(false, peer);
    const started = Date.now();
    while (settings == null || nodeId == null) {
      if (Date.now() - started > READ_TIMEOUT_MS) {
        throw new Error("Connected, but the radio did not send its settings. Keep it near the phone and try again.");
      }
      await wait(250);
    }
    rememberRadio(nodeId, peer.deviceId);
  } catch (error) {
    close();
    throw error;
  }
  return { transport, settings: () => settings, nodeId: () => nodeId, close };
}

/**
 * Add a scanned radio to the list, or update its name. A radio's first advertisement often has no
 * name, so it shows up as plain "Meshtastic" until a later packet carries the real one, such as
 * "AB12_a688", whose ending identifies the radio.
 */
export function addPeer(peers: BlePeer[], peer: BlePeer): BlePeer[] {
  const index = peers.findIndex((item) => item.deviceId === peer.deviceId);
  if (index >= 0 && (peers[index].name === peer.name || peer.name === BLE_NAME_PREFIX)) return peers;
  const next = index >= 0 ? peers.map((item, i) => (i === index ? { ...item, name: peer.name } : item)) : [...peers, peer];
  return next.sort((a, b) => a.name.localeCompare(b.name));
}

const DEVICES_KEY = "excursion-radio-devices";

function readRemembered(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(DEVICES_KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/** Remember which Bluetooth device a radio is, so it can be found again without its name. */
export function rememberRadio(nodeId: number, deviceId: string): void {
  try {
    const saved = readRemembered();
    if (saved[nodeId] === deviceId) return;
    // One radio per device: a radio set up again can come back with a new number.
    for (const [id, device] of Object.entries(saved)) if (device === deviceId) delete saved[id];
    saved[nodeId] = deviceId;
    localStorage.setItem(DEVICES_KEY, JSON.stringify(saved));
  } catch {
    /* storage unavailable: radios are found by name or by connecting instead */
  }
}

/** Connect briefly to a radio and read its node number. */
export async function identifyRadio(peer: BlePeer, options: SetupTiming = {}): Promise<number> {
  const radio = await openRadio(peer, options.makeTransport ?? (() => createTransport("beacon")));
  radio.close();
  return radio.nodeId()!;
}

/**
 * Find the nearby radios for `nodeIds` among scanned `peers`: first by the device remembered for
 * each radio, then by the ending of its Bluetooth name, and last by connecting to each remaining
 * radio in turn to read its number. Radios in `skip` (the one already connected) are never tried.
 */
export async function findRadios(
  peers: BlePeer[],
  nodeIds: number[],
  skip: string[],
  onIdentifying: (peer: BlePeer) => void,
  options: SetupTiming = {},
): Promise<Map<number, BlePeer>> {
  const found = new Map<number, BlePeer>();
  const taken = new Set(skip);
  const remembered = readRemembered();
  const take = (id: number, peer: BlePeer | undefined) => {
    if (!peer || taken.has(peer.deviceId) || found.has(id)) return;
    found.set(id, peer);
    taken.add(peer.deviceId);
  };
  for (const id of nodeIds) take(id, peers.find((peer) => peer.deviceId === remembered[id]));
  for (const id of nodeIds) take(id, peerForNode(peers.filter((peer) => !taken.has(peer.deviceId)), id));
  for (const peer of peers) {
    if (nodeIds.every((id) => found.has(id))) break;
    if (taken.has(peer.deviceId)) continue;
    onIdentifying(peer);
    try {
      const id = await identifyRadio(peer, options);
      if (nodeIds.includes(id)) take(id, peer);
    } catch {
      /* Out of reach or busy with another app; the caller reports radios still missing. */
    }
  }
  return found;
}

/**
 * Which of `nodeIds` a scanned radio probably is: the radio last reached on that Bluetooth device,
 * or else the one whose number ends in the 4 hex digits its Bluetooth name ends with.
 */
export function nodeForPeer(peer: BlePeer, nodeIds: number[]): number | undefined {
  const remembered = Object.entries(readRemembered()).find(([, device]) => device === peer.deviceId);
  if (remembered && nodeIds.includes(Number(remembered[0]))) return Number(remembered[0]);
  return nodeIds.find((id) => peerForNode([peer], id) != null);
}
