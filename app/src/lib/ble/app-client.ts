import type { BatteryReading } from "../battery";
import type { RadioSettings, RadioSetup } from "../meshtastic/setup";
import { MESH_BROADCAST_ID } from "./constants";
import { isOkText } from "../meshtastic/link";
import { createTransport, type LinkMode } from "./create-transport";
import type { BleEvent, BlePeer, BleTransport } from "./transport";

export type ConnectionState =
  | "disconnected"
  | "scanning"
  | "connected"
  | "reconnecting"
  | "error";

export const CHECK_IN_TIMEOUT_MS = 120_000;
// Meshtastic PhoneAPI accepts one text every two seconds.
const CHECK_IN_SPACING_MS = 2_200;

export interface FollowerCheckIn {
  status: "sending" | "waiting" | "received" | "ok" | "help" | "noAnswer" | "failed";
  sentAt: number;
  packetId: number | null;
  reason?: string;
}

export function isPendingCheckIn(checkIn: FollowerCheckIn | undefined, now: number): boolean {
  return Boolean(checkIn && (
    checkIn.status === "sending" ||
    ((checkIn.status === "waiting" || checkIn.status === "received") && now - checkIn.sentAt < CHECK_IN_TIMEOUT_MS)
  ));
}

export interface TrackedFollower {
  name?: string | undefined;
  id: number;
  fix: boolean | null;
  lat: number | null;
  lon: number | null;
  positionAt?: number | null;
  heardAt?: number | null;
}

export interface AppState {
  checkIns: Record<number, FollowerCheckIn>;
  mode: "idle" | LinkMode;
  connection: ConnectionState;
  error: string | null;
  deviceName: string | null;
  /** When the check-in write reached the leader. The app is waiting for a follower OK. */
  groupCheckInAt: number | null;
  gpsFix: boolean | null;
  gpsLat: number | null;
  gpsLon: number | null;
  gpsAt: number | null;
  nodeId: number | null;
  radioSettings: RadioSettings | null;
  lastRequest: { sender: number; at: number } | null;
  responses: Record<number, { status: "ok" | "help"; at: number; helpResolvedAt?: number }>;
  helpCount: Record<number, number>;
  /** The other boards. Empty until the leader hears one. */
  followers: TrackedFollower[];
  /** Latest battery report from each radio, including the connected one. */
  batteries: Record<number, BatteryReading>;
}

export function createInitialState(): AppState {
  return {
    checkIns: {},
    mode: "idle",
    connection: "disconnected",
    error: null,
    deviceName: null,
    groupCheckInAt: null,
    gpsFix: null,
    gpsLat: null,
    gpsLon: null,
    gpsAt: null,
    nodeId: null,
    radioSettings: null,
    lastRequest: null,
    responses: {},
    helpCount: {},
    followers: [],
    batteries: {},
  };
}

function upsertTracked(
  followers: TrackedFollower[],
  id: number,
  patch: Partial<Omit<TrackedFollower, "id">>,
): TrackedFollower[] {
  const previous = followers.find((follower) => follower.id === id);
  const next: TrackedFollower = {
    id,
    ...(patch.name ?? previous?.name ? { name: patch.name ?? previous?.name } : {}),
    fix: patch.fix !== undefined ? patch.fix : (previous?.fix ?? null),
    lat: patch.lat !== undefined ? patch.lat : (previous?.lat ?? null),
    lon: patch.lon !== undefined ? patch.lon : (previous?.lon ?? null),
    ...(patch.heardAt != null || previous?.heardAt != null
      ? { heardAt: Math.max(patch.heardAt ?? 0, previous?.heardAt ?? 0) } : {}),
    ...(patch.positionAt !== undefined || previous?.positionAt !== undefined
      ? { positionAt: patch.positionAt !== undefined ? patch.positionAt : previous?.positionAt } : {}),
  };
  return [...followers.filter((follower) => follower.id !== id), next].sort((a, b) => a.id - b.id);
}

export class ExcursionAppClient {
  private state = createInitialState();
  private transport: BleTransport | null = null;
  private scanLink: BleTransport | null = null;
  private scanStop: (() => void) | null = null;
  private scanGeneration = 0;
  private unsubscribe: (() => void) | null = null;
  private listeners = new Set<(state: AppState) => void>();
  private closing = false;
  private lastCheckInWrite: number | null = null;
  private groupCheckIn: AbortController | null = null;

  subscribe(listener: (state: AppState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  getState(): AppState {
    return this.state;
  }

  /**
   * Look for Excursion boards. The callback fires as each one advertises.
   * Resolves after about 10 seconds, or sooner when connectDevice runs.
   */
  async scanForDevices(onPeer: (peer: BlePeer) => void): Promise<void> {
    await this.stopDeviceScan();
    const generation = ++this.scanGeneration;
    const link = createTransport("beacon");
    this.scanLink = link;
    if (!link.scan) {
      this.scanLink = null;
      return;
    }
    try {
      await link.scan(onPeer);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10000);
        this.scanStop = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    } finally {
      if (this.scanGeneration === generation) {
        this.scanStop = null;
        this.scanLink = null;
        await link.stopScan?.();
      }
    }
  }

  async stopDeviceScan(): Promise<void> {
    this.scanGeneration += 1;
    const stop = this.scanStop;
    this.scanStop = null;
    stop?.();
    const link = this.scanLink;
    this.scanLink = null;
    await link?.stopScan?.();
  }

  /**
   * Pass a transport only from tests. The click handler must call this
   * directly so Web Bluetooth's chooser still counts as a user gesture.
   */
  async connectDevice(
    mode: LinkMode,
    transport?: BleTransport,
    remembered = false,
    peer?: BlePeer,
  ): Promise<void> {
    await this.stopDeviceScan();
    const previous = this.transport;
    this.release();
    // Do not await here. requestDevice() has to stay inside the click gesture.
    void previous?.disconnect();
    const link = transport ?? createTransport(mode);
    this.transport = link;
    this.unsubscribe = link.subscribe((event) => {
      void this.parseData(event);
    });
    this.commit({
      ...createInitialState(),
      mode,
      connection: "scanning",
    });

    try {
      await link.connect(remembered, peer);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not connect.";
      const failed = this.transport;
      this.release();
      void failed?.disconnect();
      this.commit({
        ...createInitialState(),
        connection: "error",
        error: message,
      });
      throw error instanceof Error ? error : new Error(message);
    }
  }

  async disconnect(): Promise<void> {
    await this.stopDeviceScan();
    if (!this.transport && this.state.mode === "idle") return;
    this.closing = true;
    try {
      await this.transport?.disconnect();
    } finally {
      this.release();
      this.closing = false;
      this.commit(createInitialState());
    }
  }

  async applySetup(setup: RadioSetup): Promise<void> {
    if (this.state.connection !== "connected" || !this.transport?.applySetup) {
      throw new Error("Connect the radio before applying setup.");
    }
    await this.transport.applySetup(setup);
  }

  async rename(name: string, shortName: string): Promise<void> {
    if (this.state.connection !== "connected" || !this.transport?.rename) {
      throw new Error("Connect the radio before renaming it.");
    }
    await this.transport.rename(name, shortName);
  }

  async requestPosition(targetId: number): Promise<void> {
    if (this.state.connection !== "connected" || !this.transport?.requestPosition) {
      throw new Error("Connect the leader radio before requesting a position.");
    }
    await this.transport.requestPosition(targetId);
  }

  async sendReply(leaderId: number, help: boolean): Promise<void> {
    if (this.state.connection !== "connected" || !this.transport?.sendReply) {
      throw new Error("Connect your follower radio before replying.");
    }
    await this.transport.sendReply(leaderId, help);
  }

  async sendGroupCheckIn(targets: number[]): Promise<void> {
    const link = this.transport;
    if (!link || this.groupCheckIn) return;
    const batch = new AbortController();
    this.groupCheckIn = batch;
    try {
      for (const target of new Set(targets)) {
        if (batch.signal.aborted || this.transport !== link || this.state.connection !== "connected") break;
        await this.sendCheckIn(target, [target], batch.signal).catch(() => undefined);
      }
    } finally {
      if (this.groupCheckIn === batch) this.groupCheckIn = null;
    }
  }

  cancelQueuedCheckIns(): void {
    this.groupCheckIn?.abort();
  }

  /** Send one check-in through the connected leader. */
  async sendCheckIn(targetId: number, groupIds: number[] = [targetId], signal?: AbortSignal): Promise<void> {
    if (!this.transport || this.state.connection !== "connected") {
      throw new Error("Connect the beacon before sending a check-in.");
    }
    const link = this.transport;
    const existing = this.state.checkIns[targetId];
    if (existing && isPendingCheckIn(existing, Date.now())) return;
    if (this.lastCheckInWrite !== null) {
      const remaining = CHECK_IN_SPACING_MS - (performance.now() - this.lastCheckInWrite);
      if (remaining > 0 && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, remaining);
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
    }
    if (signal?.aborted) return;
    const previous = this.state.checkIns[targetId];
    const now = Date.now();
    if (previous && isPendingCheckIn(previous, now)) return;
    const attempt: FollowerCheckIn = { status: "sending", sentAt: now, packetId: null };
    this.commit({ ...this.state, error: null });
    for (const id of groupIds) this.updateCheckIn(id, attempt);
    try {
      if (this.transport !== link || this.state.connection !== "connected" || this.closing) {
        throw new Error("The leader radio disconnected before this check-in could send.");
      }
      await link.sendCheckIn(targetId);
      this.lastCheckInWrite = performance.now();
    } catch (error) {
      if (this.transport !== link) throw error;
      const message = error instanceof Error ? error.message : "Check-in did not reach the beacon.";
      for (const id of groupIds) {
        if (this.state.checkIns[id] === attempt || this.state.checkIns[id]?.status === "waiting") {
          this.updateCheckIn(id, { ...attempt, status: "failed", reason: message });
        }
      }
      this.commit({ ...this.state, error: message });
      throw error instanceof Error ? error : new Error(message);
    }
    if (targetId === MESH_BROADCAST_ID) {
      for (const id of groupIds) {
        if (this.state.checkIns[id] === attempt) {
          this.updateCheckIn(id, { ...attempt, status: "waiting" });
        }
      }
    }
    this.commit({ ...this.state, groupCheckInAt: now });
  }

  private updateCheckIn(id: number, checkIn: FollowerCheckIn): void {
    this.commit({ ...this.state, checkIns: { ...this.state.checkIns, [id]: checkIn } });
  }

  async parseData(event: BleEvent): Promise<void> {
    switch (event.type) {
      case "connected":
        this.commit({ ...this.state, connection: "connected", error: null, deviceName: event.deviceName });
        return;
      case "disconnected":
        if (this.closing || !event.unexpected) return;
        this.commit({
          ...this.state,
          connection: "disconnected",
          error: this.state.error ?? "The radio link dropped. Select Disconnect, then use Find radio to try again.",
        });
        return;
      case "reconnecting":
        this.commit({ ...this.state, connection: "reconnecting", radioSettings: null, error: null });
        return;
      case "error":
        this.commit({ ...this.state, error: event.message });
        return;
      case "my-node":
        this.commit({ ...this.state, nodeId: event.id });
        return;
      case "radio-ready":
        this.commit({ ...this.state, radioSettings: event.settings });
        return;
      case "node-seen":
        this.commit({
          ...this.state,
          followers: upsertTracked(this.state.followers, event.id, { name: event.name, heardAt: event.at }),
        });
        return;
      case "heard":
        if (this.state.followers.some(({ id }) => id === event.id)) {
          this.commit({
            ...this.state,
            followers: upsertTracked(this.state.followers, event.id, { heardAt: event.at }),
          });
        }
        return;
      case "battery":
        this.commit({
          ...this.state,
          batteries: { ...this.state.batteries, [event.id]: { percent: event.percent, voltage: event.voltage, at: Date.now() } },
        });
        return;
      case "checkin-sent": {
        const checkIn = this.state.checkIns[event.id];
        if (checkIn?.status === "sending") {
          this.updateCheckIn(event.id, { ...checkIn, status: "waiting", packetId: event.packetId });
        }
        return;
      }
      case "checkin-ack":
      case "checkin-failed": {
        const checkIn = this.state.checkIns[event.id];
        if (checkIn?.packetId !== event.packetId || checkIn.status !== "waiting") return;
        this.updateCheckIn(event.id, event.type === "checkin-ack"
          ? { ...checkIn, status: "received" }
          : { ...checkIn, status: event.noAnswer ? "noAnswer" : "failed", reason: event.reason });
        return;
      }
      case "live": {
        const now = Date.now();
        const sender = event.fromId;
        const followerOk = event.text != null && isOkText(event.text);
        const text = event.text?.trim().toUpperCase();
        const followerHelp = text === "HELP" || text === "NEED HELP" || text === "NEEDS HELP" ||
          text === "EMERGENCY" || text === "NOT OKAY" || text?.startsWith("NEEDS HELP ");
        const checkIn = sender == null ? undefined : this.state.checkIns[sender];
        if (sender != null && (followerOk || followerHelp)) {
          this.updateCheckIn(sender, {
            sentAt: checkIn?.sentAt ?? this.state.groupCheckInAt ?? now,
            packetId: checkIn?.packetId ?? null,
            status: followerHelp ? "help" : "ok",
          });
        }
        const previousResponse = sender == null ? undefined : this.state.responses[sender];
        const gps = event.gps;
        let followers = this.state.followers;
        if (sender != null && this.state.checkIns[sender] && (followerOk || followerHelp)) {
          followers = upsertTracked(followers, sender, {});
        }
        if (event.followerGoneId != null) {
          followers = followers.filter((follower) => follower.id !== event.followerGoneId);
        }
        if (event.followerGps) {
          followers = upsertTracked(
            followers,
            event.followerGps.id,
            {
              name: event.followerGps.name ?? undefined,
              fix: event.followerGps.fix,
              lat: event.followerGps.lat,
              lon: event.followerGps.lon,
              positionAt: event.followerGps.positionAt,
              heardAt: event.followerGps.heardAt,
            },
          );
        }
        this.commit({
          ...this.state,
          followers,
          gpsFix: gps ? gps.fix : this.state.gpsFix,
          gpsLat: gps ? gps.lat : this.state.gpsLat,
          gpsLon: gps ? gps.lon : this.state.gpsLon,
          gpsAt: gps ? gps.at ?? null : this.state.gpsAt,
          responses: sender != null && (followerOk || followerHelp)
            ? { ...this.state.responses, [sender]: followerHelp
                ? { at: now, status: "help" }
                : { at: now, status: "ok", helpResolvedAt: previousResponse?.status === "help"
                    ? now : previousResponse?.helpResolvedAt } }
            : this.state.responses,
          lastRequest: sender != null && text === "CHECK IN" ? { sender, at: now } : this.state.lastRequest,
          helpCount: sender != null && followerHelp
            ? { ...this.state.helpCount, [sender]: (this.state.helpCount[sender] ?? 0) + 1 }
            : this.state.helpCount,
        });
        return;
      }
      default:
        return;
    }
  }

  dismissError(): void {
    if (!this.state.error) return;
    this.commit({ ...this.state, error: null });
  }

  private release(): void {
    this.cancelQueuedCheckIns();
    this.groupCheckIn = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.transport = null;
  }

  private commit(next: AppState): void {
    this.state = next;
    for (const listener of this.listeners) listener(this.state);
  }
}
