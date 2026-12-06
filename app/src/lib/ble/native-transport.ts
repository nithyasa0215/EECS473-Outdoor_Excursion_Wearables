import type { RadioSetup } from "../meshtastic/setup";
import { Capacitor } from "@capacitor/core";
import { MeshLink } from "../meshtastic/link";
import { viewToBytes } from "./bytes";
import type { BleEvent, BlePeer, BleTransport } from "./transport";
import {
  BLE_NAME_PREFIX,
  FROM_RADIO_UUID,
  LIVE_RX_UUID,
  LIVE_SERVICE_UUID,
  LIVE_TX_UUID,
} from "./uuids";

/**
 * Core Bluetooth link for the iPhone app.
 *
 * Safari has no Web Bluetooth, so this class runs inside the Capacitor shell,
 * not in the browser. The dashboard still talks to BleTransport. Notifications
 * are parsed by the same eventsFromNotify path Chrome uses.
 *
 * Build it on a Mac (the iOS simulator has no radio):
 *   npm run cap:sync
 *   npx cap open ios
 * In Xcode, add NSBluetoothAlwaysUsageDescription to Info.plist, pick your
 * iPhone, and run. See README.md, "iPhone".
 */

const RECONNECT_ATTEMPTS = 3;
const PAIRING_TIMEOUT_MS = 60_000;
const STABLE_CONNECTION_MS = 30_000;
const RADIO_QUEUE_POLL_MS = 5_000;
const DEVICE_ID_KEY = "excursion.nativeDeviceId";
const DEVICE_NAME_KEY = "excursion.nativeDeviceName";

/**
 * initialize() builds a new iOS Bluetooth controller. Calling it again after a
 * scan drops the boards that scan found, and connect then waits until timeout.
 * One controller per central for the life of the page.
 */
const preparedCentrals = new WeakSet<object>();

const DISPLAY = {
  scanning: `Looking for ${BLE_NAME_PREFIX}…`,
  cancel: "Cancel",
  availableDevices: "Beacons",
  noDeviceFound: `No ${BLE_NAME_PREFIX} in range. Is the ESP32 advertising?`,
};

interface GattProperties {
  read: boolean;
  write: boolean;
  writeWithoutResponse: boolean;
  notify: boolean;
  indicate: boolean;
}

interface GattCharacteristic {
  uuid: string;
  properties: GattProperties;
}

interface GattService {
  uuid: string;
  characteristics: GattCharacteristic[];
}

interface NativeDevice {
  deviceId: string;
  name?: string;
}

interface NativeScanResult {
  device: NativeDevice;
  localName?: string;
  uuids?: string[];
}

/**
 * The slice of @capacitor-community/bluetooth-le this app uses.
 * Tests pass a fake. The phone build uses BleClient.
 */
export interface NativeCentral {
  initialize(options?: { androidNeverForLocation?: boolean }): Promise<void>;
  isEnabled(): Promise<boolean>;
  setDisplayStrings?(strings: typeof DISPLAY): Promise<void>;
  requestDevice(options: {
    services?: string[];
    optionalServices?: string[];
    namePrefix?: string;
    displayMode?: "alert" | "list";
  }): Promise<NativeDevice>;
  /** Boards this phone is already connected to. They stop advertising, so a scan misses them. */
  getConnectedDevices?(services: string[]): Promise<NativeDevice[]>;
  requestLEScan?(
    options: {
      services?: string[];
      namePrefix?: string;
      optionalServices?: string[];
      allowDuplicates?: boolean;
    },
    callback: (result: NativeScanResult) => void,
  ): Promise<void>;
  stopLEScan?(): Promise<void>;
  getDevices(deviceIds: string[]): Promise<NativeDevice[]>;
  connect(
    deviceId: string,
    onDisconnect?: (deviceId: string) => void,
    options?: { timeout?: number; skipDescriptorDiscovery?: boolean },
  ): Promise<void>;
  disconnect(deviceId: string): Promise<void>;
  getServices(deviceId: string): Promise<GattService[]>;
  read(deviceId: string, service: string, characteristic: string): Promise<DataView>;
  write(deviceId: string, service: string, characteristic: string, value: DataView, options?: { timeout?: number }): Promise<void>;
  writeWithoutResponse(
    deviceId: string,
    service: string,
    characteristic: string,
    value: DataView,
  ): Promise<void>;
  startNotifications(
    deviceId: string,
    service: string,
    characteristic: string,
    callback: (value: DataView) => void,
    options?: { timeout?: number },
  ): Promise<void>;
  stopNotifications(deviceId: string, service: string, characteristic: string): Promise<void>;
}

export function isIosShell(): boolean {
  return Capacitor.getPlatform() === "ios";
}

export function rememberedNativeBeaconName(): string | null {
  return readStorage(DEVICE_NAME_KEY);
}

export class NativeBleTransport implements BleTransport {
  /**
   * Save this board as the one to reconnect to. Off for the short connection that sets up a
   * follower, so the leader stays the remembered board.
   */
  remembers = true;
  private listeners = new Set<(event: BleEvent) => void>();
  private central: NativeCentral | null = null;
  private deviceId: string | null = null;
  private deviceName = BLE_NAME_PREFIX;
  /** Open check-ins, kept across reconnects. See MeshLink. */
  private readonly pendingCheckIns = new Map<number, number>();
  private writeTarget: { uuid: string; withoutResponse: boolean } | null = null;
  private wantLink = false;
  private reconnectsLeft = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private opening = false;
  private connectionGeneration = 0;
  private connectedAt: number | null = null;
  private link: MeshLink | null = null;
  private queuePoll: ReturnType<typeof setInterval> | null = null;
  private draining = false;
  private drainAgain = false;

  constructor(private readonly injected?: NativeCentral) {}

  subscribe(listener: (event: BleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Report every board advertising Meshtastic. Does not connect.
   * Call stopScan before connecting, or the phone drops the new link.
   */
  async scan(onPeer: (peer: BlePeer) => void): Promise<void> {
    const central = this.injected ?? (await loadCapacitorBle());
    this.central = central;
    await prepareCentral(central);
    await central.setDisplayStrings?.(DISPLAY);
    await central.stopLEScan?.().catch(() => undefined);
    if (!central.requestLEScan) {
      const device = await central.requestDevice({
        services: [LIVE_SERVICE_UUID],
        namePrefix: BLE_NAME_PREFIX,
        displayMode: "list",
      });
      onPeer({ deviceId: device.deviceId, name: device.name || BLE_NAME_PREFIX });
      return;
    }
    await central.requestLEScan(
      {
        services: [LIVE_SERVICE_UUID],
        // Keep listening. The first packet often has no name, and iOS will not
        // deliver another if duplicates are suppressed.
        allowDuplicates: true,
      },
      (result) => {
        const name = boardName(result);
        if (!isMeshPeer(result)) return;
        onPeer({ deviceId: result.device.deviceId, name });
      },
    );
    // A Meshtastic board stops advertising while anything is connected to it, for example
    // the Meshtastic app in the background. List the ones this phone already holds too.
    try {
      const connected = (await central.getConnectedDevices?.([LIVE_SERVICE_UUID])) ?? [];
      for (const device of connected) {
        onPeer({ deviceId: device.deviceId, name: device.name || BLE_NAME_PREFIX });
      }
    } catch {
      /* Not offered on this platform. The scan still runs. */
    }
  }

  async stopScan(): Promise<void> {
    await this.central?.stopLEScan?.().catch(() => undefined);
  }

  async connect(remembered = false, peer?: BlePeer): Promise<void> {
    this.wantLink = true;
    this.reconnectsLeft = RECONNECT_ATTEMPTS;
    const central = this.injected ?? (await loadCapacitorBle());
    this.central = central;
    try {
      await prepareCentral(central);
      await central.setDisplayStrings?.(DISPLAY);
      await this.stopScan();
      const device = peer
        ? { deviceId: peer.deviceId, name: peer.name }
        : remembered
          ? await this.savedDevice(central)
          : await this.pickDevice(central);
      await this.open(central, device);
    } catch (error) {
      this.wantLink = false;
      throw explainBleError(error);
    }
  }

  async disconnect(): Promise<void> {
    this.wantLink = false;
    this.connectionGeneration += 1;
    this.connectedAt = null;
    this.link = null;
    this.stopQueuePolling();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.pendingCheckIns.clear();
    const central = this.central;
    const deviceId = this.deviceId;
    this.writeTarget = null;
    this.deviceId = null;
    if (central && deviceId) {
      try {
        await central.disconnect(deviceId);
      } catch {
        /* the link is already gone */
      }
    }
    this.emit({ type: "disconnected", unexpected: false });
  }

  async applySetup(setup: RadioSetup): Promise<void> {
    if (!this.link) throw new Error("Connect a radio first.");
    await this.link.applySetup(setup);
  }

  async rename(name: string, shortName: string): Promise<void> {
    if (!this.link) throw new Error("Connect a radio first.");
    await this.link.rename(name, shortName);
  }

  async requestPosition(targetId: number): Promise<void> {
    if (!this.link) throw new Error("Connect a radio first.");
    await this.link.requestPosition(targetId);
  }

  async sendReply(targetId: number, help: boolean): Promise<void> {
    if (!this.link) throw new Error("Connect a radio first.");
    await this.link.sendReply(targetId, help);
  }

  async sendCheckIn(targetId: number): Promise<void> {
    const central = this.central;
    const deviceId = this.deviceId;
    if (!central || !deviceId || !this.writeTarget) {
      throw new Error("The beacon is not ready for commands yet.");
    }
    if (!this.link) throw new Error("The beacon is not ready for commands yet.");
    await this.link.sendCheckIn(targetId);
  }

  private async pickDevice(central: NativeCentral): Promise<NativeDevice> {
    // Scan for a named Meshtastic board when the native scanner is available.
    if (central.requestLEScan && central.stopLEScan) {
      return this.scanForLeader(central);
    }
    return central.requestDevice({
      services: [LIVE_SERVICE_UUID],
      namePrefix: BLE_NAME_PREFIX,
      displayMode: "list",
    });
  }

  private scanForLeader(central: NativeCentral): Promise<NativeDevice> {
    const scan = central.requestLEScan?.bind(central);
    const stop = central.stopLEScan?.bind(central);
    if (!scan || !stop) {
      return Promise.reject(new Error(`No ${BLE_NAME_PREFIX} in range. Is the ESP32 advertising?`));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (device?: NativeDevice, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void stop().catch(() => undefined);
        if (device) resolve(device);
        else reject(error ?? new Error(`No ${BLE_NAME_PREFIX} in range. Is the ESP32 advertising?`));
      };
      const timer = setTimeout(() => {
        finish(undefined, new Error(`No ${BLE_NAME_PREFIX} in range. Is the ESP32 advertising?`));
      }, 12000);
      void scan(
        {
          services: [LIVE_SERVICE_UUID],
          allowDuplicates: true,
        },
        (result) => {
          const name = boardName(result);
          if (!isMeshPeer(result)) return;
          finish({ deviceId: result.device.deviceId, name });
        },
      ).catch((error: unknown) => finish(undefined, explainBleError(error)));
    });
  }

  private async savedDevice(central: NativeCentral): Promise<NativeDevice> {
    const deviceId = readStorage(DEVICE_ID_KEY);
    if (!deviceId) {
      throw new Error(`This phone has no saved beacon yet. Choose ${BLE_NAME_PREFIX} once.`);
    }
    const found = await central.getDevices([deviceId]);
    const device = found.find((item) => item.deviceId === deviceId);
    if (!device) {
      throw new Error(`The saved beacon is not available. Choose ${BLE_NAME_PREFIX} from the list.`);
    }
    return device;
  }

  private async open(central: NativeCentral, device: NativeDevice): Promise<void> {
    const generation = ++this.connectionGeneration;
    let dropped = false;
    let initialWrite = true;
    this.opening = true;
    this.deviceId = device.deviceId;
    this.deviceName = device.name || readStorage(DEVICE_NAME_KEY) || BLE_NAME_PREFIX;
    try {
      // Meshtastic notifications work without waiting for descriptor discovery.
      if (!this.injected) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await central.connect(device.deviceId, () => {
        if (generation !== this.connectionGeneration) return;
        dropped = true;
        this.handleDrop();
      }, {
        timeout: PAIRING_TIMEOUT_MS,
        skipDescriptorDiscovery: true,
      });
      const services = await central.getServices(device.deviceId);
      const service = services.find((item) => sameUuid(item.uuid, LIVE_SERVICE_UUID));
      if (!service) {
        throw new Error(
          `The phone is connected, but the beacon does not expose ${LIVE_SERVICE_UUID}.`,
        );
      }
      const fromNum = service.characteristics.find((item) => sameUuid(item.uuid, LIVE_TX_UUID));
      if (!fromNum) {
        throw new Error(`${BLE_NAME_PREFIX} is missing the FromNum characteristic ${LIVE_TX_UUID}.`);
      }
      const toRadio = service.characteristics.find((item) => sameUuid(item.uuid, LIVE_RX_UUID));
      if (!toRadio) {
        throw new Error(`${BLE_NAME_PREFIX} is missing the ToRadio characteristic ${LIVE_RX_UUID}.`);
      }
      const fromRadio = service.characteristics.find((item) => sameUuid(item.uuid, FROM_RADIO_UUID));
      if (!fromRadio) {
        throw new Error(`${BLE_NAME_PREFIX} is missing the FromRadio characteristic ${FROM_RADIO_UUID}.`);
      }
      const link = new MeshLink(
        (bytes) => {
          if (generation !== this.connectionGeneration || dropped || !this.wantLink) {
            return Promise.reject(new Error("The radio disconnected."));
          }
          return this.writeMesh(central, device.deviceId, bytes, initialWrite ? PAIRING_TIMEOUT_MS : undefined);
        },
        (event) => this.emit(event),
        this.pendingCheckIns,
      );

      this.link = link;
      await this.subscribeChar(central, device.deviceId, LIVE_TX_UUID, generation);
      await link.configure(PAIRING_TIMEOUT_MS + 2_000);
      if (dropped || !this.wantLink || generation !== this.connectionGeneration) {
        throw new Error("The radio disconnected before setup finished.");
      }
      initialWrite = false;
      this.writeTarget = { uuid: LIVE_RX_UUID, withoutResponse: false };
      if (this.remembers) {
        writeStorage(DEVICE_ID_KEY, device.deviceId);
        writeStorage(DEVICE_NAME_KEY, this.deviceName);
      }
      this.opening = false;
      this.connectedAt = Date.now();
      // FromNum wakes the reader normally. A missed notification or failed
      // read can leave packets queued until the radio sends something else.
      this.queuePoll = setInterval(() => {
        if (this.link === link && !globalThis.document?.hidden) {
          void this.drain(central, device.deviceId);
        }
      }, RADIO_QUEUE_POLL_MS);
      this.emit({ type: "connected", deviceName: this.deviceName });
      await this.drain(central, device.deviceId);
    } catch (error) {
      if (generation === this.connectionGeneration) {
        this.connectionGeneration += 1;
        this.link = null;
        this.writeTarget = null;
        await central.disconnect(device.deviceId).catch(() => undefined);
      }
      throw error;
    } finally {
      this.opening = false;
    }
  }

  private async subscribeChar(
    central: NativeCentral,
    deviceId: string,
    characteristic: string,
    generation: number,
  ): Promise<void> {
    await central.startNotifications(deviceId, LIVE_SERVICE_UUID, characteristic, () => {
      const current = this.central;
      const id = this.deviceId;
      if (!current || !id || !this.writeTarget || generation !== this.connectionGeneration) return;
      void this.drain(current, id);
    }, { timeout: PAIRING_TIMEOUT_MS });
  }

  private async writeMesh(central: NativeCentral, deviceId: string, bytes: Uint8Array, timeout?: number): Promise<void> {
    const copy = new Uint8Array(bytes);
    await central.write(deviceId, LIVE_SERVICE_UUID, LIVE_RX_UUID, new DataView(copy.buffer), timeout === undefined ? undefined : { timeout });
  }

  /** FromNum only says the queue moved. Each read is one FromRadio protobuf. */
  private async drain(central: NativeCentral, deviceId: string): Promise<void> {
    const link = this.link;
    if (!link || !this.wantLink) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        while (this.wantLink && this.link === link) {
          let bytes: Uint8Array;
          try {
            bytes = viewToBytes(await central.read(deviceId, LIVE_SERVICE_UUID, FROM_RADIO_UUID));
          } catch {
            break;
          }
          if (bytes.length === 0 || !this.wantLink || this.link !== link) break;
          link.push(bytes);
        }
      } while (this.drainAgain && this.wantLink && this.link === link);
    } finally {
      this.draining = false;
    }
  }

  private handleDrop(): void {
    this.stopQueuePolling();
    this.writeTarget = null;
    this.link = null;
    if (!this.wantLink || !this.deviceId || !this.central || this.opening) return;
    if (this.connectedAt != null && Date.now() - this.connectedAt >= STABLE_CONNECTION_MS) {
      this.reconnectsLeft = RECONNECT_ATTEMPTS;
    }
    this.connectedAt = null;
    if (this.reconnectsLeft <= 0) {
      this.wantLink = false;
      this.emit({ type: "disconnected", unexpected: true });
      return;
    }
    this.reconnectsLeft -= 1;
    this.emit({ type: "reconnecting" });
    const central = this.central;
    const device = { deviceId: this.deviceId, name: this.deviceName };
    const waitMs = (RECONNECT_ATTEMPTS - this.reconnectsLeft) * 1000;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantLink) return;
      this.open(central, device).catch((error: unknown) => {
        this.emit({ type: "error", message: explainBleError(error).message });
        this.handleDrop();
      });
    }, waitMs);
  }

  private stopQueuePolling(): void {
    if (this.queuePoll != null) clearInterval(this.queuePoll);
    this.queuePoll = null;
  }

  private emit(event: BleEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

async function prepareCentral(central: NativeCentral): Promise<void> {
  if (!preparedCentrals.has(central)) {
    await central.initialize({ androidNeverForLocation: true });
    preparedCentrals.add(central);
  }
  if (!(await central.isEnabled())) {
    throw new Error("Bluetooth is off. Turn it on, then look again.");
  }
}

function boardName(result: NativeScanResult): string {
  return result.localName || result.device.name || BLE_NAME_PREFIX;
}

function isMeshPeer(result: NativeScanResult): boolean {
  const name = `${result.localName ?? ""} ${result.device.name ?? ""}`.toLowerCase();
  if (name.includes(BLE_NAME_PREFIX.toLowerCase())) return true;
  return (result.uuids ?? []).some((uuid) => sameUuid(uuid, LIVE_SERVICE_UUID));
}

async function loadCapacitorBle(): Promise<NativeCentral> {
  const { BleClient } = await import("@capacitor-community/bluetooth-le");
  return BleClient;
}

function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

const memoryStore = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch {
    /* private mode */
  }
  return memoryStore.get(key) ?? null;
}

function writeStorage(key: string, value: string): void {
  memoryStore.set(key, value);
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

function explainBleError(error: unknown): Error {
  const message = error instanceof Error ? error.message : "Could not open the beacon.";
  if (/peer removed pairing information/i.test(message)) {
    return new Error("Forget this radio in system Bluetooth settings, then use Find radio in Excursion to pair again.");
  }
  if (/write timeout|did not take the message|set notifications timeout/i.test(message)) {
    return new Error("Bluetooth setup timed out. Keep the radio nearby and confirm its PIN prompt, then try Find radio again.");
  }
  if (/connection timeout/i.test(message)) {
    return new Error(
      `The phone found ${BLE_NAME_PREFIX}, then the link timed out. Reset the ESP32, keep it next to the phone, and connect again.`,
    );
  }
  if (/unsupported/i.test(message)) {
    return new Error("Bluetooth needs a real iPhone. The iOS simulator has no radio.");
  }
  if (/denied|unauthorized|permission/i.test(message)) {
    return new Error(
      "Bluetooth permission is off for Excursion. Enable it in Settings, then connect again.",
    );
  }
  return error instanceof Error ? error : new Error(message);
}
