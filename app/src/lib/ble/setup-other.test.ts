import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Config } from "@meshtastic/protobufs";
import { Protobuf } from "@meshtastic/core";
import {
  BATTERY_REPORT_SECONDS, GPS_BROADCAST_SECONDS, GPS_UPDATE_SECONDS, HOP_LIMIT, type RadioSettings, type RadioSetup,
} from "../meshtastic/setup.ts";
import {
  addPeer, applyProfileToRadio, findRadios, nodeForPeer, confirmRadio, peerForNode, renameOtherRadio, setUpOtherRadio, setUpRadiosInTurn, type OtherSetupStep,
} from "./setup-other.ts";
import type { BleEvent, BlePeer, BleTransport } from "./transport.ts";

const setup: RadioSetup = {
  profile: { channel: "Excursion", region: "US", preset: "LONG_TURBO", key: Array.from({ length: 32 }, (_, i) => i) },
  name: "Ana",
  shortName: "ANA",
};

/** What a radio reports once it has the group setup. */
function setUpSettings(overrides: Partial<RadioSettings> = {}): RadioSettings {
  return {
    name: "Ana",
    shortName: "ANA",
    channel: "Excursion",
    key: setup.profile.key,
    region: Protobuf.Config.Config_LoRaConfig_RegionCode.US,
    preset: Config.Config_LoRaConfig_ModemPreset.LONG_TURBO,
    positionInterval: GPS_BROADCAST_SECONDS,
    gpsUpdateInterval: GPS_UPDATE_SECONDS,
    gpsMode: Config.Config_PositionConfig_GpsMode.ENABLED,
    fixedPosition: false,
    smartPosition: true,
    precision: 32,
    frequencySlot: 0,
    usesPreset: true,
    hopLimit: HOP_LIMIT,
    batteryReports: true,
    batteryInterval: BATTERY_REPORT_SECONDS,
    ...overrides,
  };
}

/** A stand-in radio connection: reports a node number and settings, records what was done. */
function fakeRadio(log: string[], nodeId: number, settings: RadioSettings): BleTransport {
  let listener: ((event: BleEvent) => void) | null = null;
  return {
    async connect() {
      log.push(`connect ${nodeId.toString(16)}`);
      listener?.({ type: "my-node", id: nodeId });
      listener?.({ type: "radio-ready", settings });
    },
    async disconnect() { log.push(`disconnect ${nodeId.toString(16)}`); },
    async writeCommand() { /* not used */ },
    async applySetup(applied: RadioSetup) { log.push(`apply ${applied.name}/${applied.shortName}`); },
    async rename(name: string, shortName: string) { log.push(`rename ${name}/${shortName}`); },
    subscribe(next) {
      listener = next;
      return () => { listener = null; };
    },
  } as BleTransport;
}

const peer: BlePeer = { deviceId: "ble-a688", name: "Meshtastic_a688" };
/** No waiting between tries in tests. */
const fast = { firstTryMs: 0, retryMs: 0 };

/** A radio still restarting: Bluetooth cannot reach it yet. */
function restartingRadio(log: string[]): BleTransport {
  return {
    async connect() { log.push("not back yet"); throw new Error("Device not found"); },
    async disconnect() { /* nothing open */ },
    async writeCommand() { /* not used */ },
    subscribe() { return () => undefined; },
  } as BleTransport;
}

describe("setUpOtherRadio", () => {
  it("connects, applies the setup, lets go, and connects again to confirm it", async () => {
    const log: string[] = [];
    const steps: OtherSetupStep[] = [];
    // Before setup the radio is unconfigured; after its restart it reports the group setup.
    const radios = [fakeRadio(log, 0x1001a688, setUpSettings({ channel: "", region: 0 })),
      fakeRadio(log, 0x1001a688, setUpSettings())];
    const result = await setUpOtherRadio(peer, setup, (step) => steps.push(step),
      { makeTransport: () => radios.shift()!, ...fast });
    assert.deepEqual(result, { nodeId: 0x1001a688, confirmed: true });
    assert.deepEqual(steps, ["connecting", "applying", "restarting", "checking"]);
    assert.deepEqual(log, ["connect 1001a688", "apply Ana/ANA", "disconnect 1001a688", "connect 1001a688", "disconnect 1001a688"]);
  });

  it("uses the node number read after the restart, since setting the first region can change it", async () => {
    const log: string[] = [];
    const radios = [fakeRadio(log, 0x1001a688, setUpSettings({ region: 0 })), fakeRadio(log, 0x77c3d4e5, setUpSettings())];
    const result = await setUpOtherRadio(peer, setup, () => undefined, { makeTransport: () => radios.shift()!, ...fast });
    assert.equal(result.nodeId, 0x77c3d4e5);
    assert.equal(result.confirmed, true);
  });

  it("does not confirm a radio that is not sending battery reports over LoRa", async () => {
    const log: string[] = [];
    const radios = [fakeRadio(log, 0x1001a688, setUpSettings()), fakeRadio(log, 0x1001a688, setUpSettings({ batteryReports: false }))];
    const result = await setUpOtherRadio(peer, setup, () => undefined, { makeTransport: () => radios.shift()!, ...fast });
    assert.equal(result.confirmed, false);
  });

  it("reports an unconfirmed setup when the radio reads back different settings", async () => {
    const log: string[] = [];
    const radios = [fakeRadio(log, 0x1001a688, setUpSettings()), fakeRadio(log, 0x1001a688, setUpSettings({ hopLimit: 3 }))];
    const result = await setUpOtherRadio(peer, setup, () => undefined, { makeTransport: () => radios.shift()!, ...fast });
    assert.equal(result.confirmed, false);
  });

  it("lets go of the radio when applying the setup fails", async () => {
    const log: string[] = [];
    const failing = fakeRadio(log, 0x1001a688, setUpSettings());
    failing.applySetup = async () => { throw new Error("The radio refused the settings."); };
    await assert.rejects(
      setUpOtherRadio(peer, setup, () => undefined, { makeTransport: () => failing, ...fast }),
      /refused/,
    );
    assert.deepEqual(log, ["connect 1001a688", "disconnect 1001a688"]);
  });
});

describe("confirmRadio", () => {
  it("keeps trying until the radio is back from its restart", async () => {
    const log: string[] = [];
    const radios = [restartingRadio(log), restartingRadio(log), fakeRadio(log, 0x1001a688, setUpSettings())];
    const steps: OtherSetupStep[] = [];
    const result = await confirmRadio(peer, setup, (step) => steps.push(step), { makeTransport: () => radios.shift()!, ...fast });
    assert.deepEqual(result, { nodeId: 0x1001a688, confirmed: true });
    assert.deepEqual(log, ["not back yet", "not back yet", "connect 1001a688", "disconnect 1001a688"]);
    assert.deepEqual(steps, ["restarting", "restarting", "restarting", "checking"]);
  });

  it("gives up with a clear message when the radio never comes back", async () => {
    const log: string[] = [];
    await assert.rejects(
      confirmRadio(peer, setup, () => undefined, { makeTransport: () => restartingRadio(log), firstTryMs: 0, retryMs: 5, giveUpMs: 30 }),
      /did not come back after restarting.*Device not found/,
    );
    assert.ok(log.length >= 2, "tried more than once");
  });
});

describe("setUpRadiosInTurn", () => {
  it("writes one radio at a time and starts the next while the previous one restarts", async () => {
    const log: string[] = [];
    let releaseFirstCheck = () => undefined as void;
    const firstCheck = new Promise<void>((resolve) => { releaseFirstCheck = resolve; });
    await setUpRadiosInTurn(
      ["A", "B", "C"],
      async (item) => {
        log.push(`write ${item}`);
        // B's write starts before A's check has finished.
        if (item === "B") releaseFirstCheck();
        return item !== "C";
      },
      async (item) => {
        if (item === "A") await firstCheck;
        log.push(`checked ${item}`);
      },
    );
    assert.ok(log.indexOf("write B") < log.indexOf("checked A"), "B was written while A was still restarting");
    assert.ok(log.includes("checked A") && log.includes("checked B"));
    assert.ok(!log.includes("checked C"), "a failed write is not checked");
  });

  it("waits for every check, even when one fails", async () => {
    const done: string[] = [];
    await setUpRadiosInTurn(["A", "B"], async () => true, async (item) => {
      if (item === "A") throw new Error("lost");
      done.push(item);
    });
    assert.deepEqual(done, ["B"]);
  });
});

describe("renameOtherRadio", () => {
  it("renames the radio, then checks the new name after it restarts", async () => {
    const log: string[] = [];
    const radios = [fakeRadio(log, 0x1001a688, setUpSettings()), fakeRadio(log, 0x1001a688, setUpSettings({ name: "Bea", shortName: "BEA" }))];
    const steps: OtherSetupStep[] = [];
    const result = await renameOtherRadio(peer, 0x1001a688, "Bea", "BEA", (step) => steps.push(step),
      { makeTransport: () => radios.shift()!, ...fast });
    assert.deepEqual(result, { confirmed: true });
    assert.deepEqual(log, ["connect 1001a688", "rename Bea/BEA", "disconnect 1001a688", "connect 1001a688", "disconnect 1001a688"]);
    assert.deepEqual(steps, ["connecting", "applying", "restarting", "checking"]);
  });

  it("refuses to rename a different radio that shares the Bluetooth digits", async () => {
    const log: string[] = [];
    await assert.rejects(
      renameOtherRadio(peer, 0x1001a688, "Bea", "BEA", () => undefined, { makeTransport: () => fakeRadio(log, 0x2002a688, setUpSettings()), ...fast }),
      /different radio \(!2002a688\)/,
    );
    assert.ok(!log.some((line) => line.startsWith("rename")));
  });
});

describe("peerForNode", () => {
  it("matches a radio by the last 4 digits of its node number in its Bluetooth name", () => {
    const peers = [{ deviceId: "x", name: "BEN_19e8" }, { deviceId: "y", name: "Meshtastic_A688" }];
    assert.equal(peerForNode(peers, 0x1001a688)?.deviceId, "y");
    assert.equal(peerForNode(peers, 0x100219e8)?.deviceId, "x");
    assert.equal(peerForNode(peers, 0x10037c21), undefined);
  });
});

describe("applyProfileToRadio", () => {
  it("writes the new group settings and keeps the radio's own name", async () => {
    const log: string[] = [];
    const radio = fakeRadio(log, 0x1001a688, setUpSettings({ name: "Ana Lopez", shortName: "ANA" }));
    const profile = { ...setup.profile, channel: "Trail2", preset: "LONG_FAST" as const };
    const written = await applyProfileToRadio(peer, 0x1001a688, profile, () => undefined, { makeTransport: () => radio, ...fast });
    assert.deepEqual(written, { profile, name: "Ana Lopez", shortName: "ANA" });
    assert.deepEqual(log, ["connect 1001a688", "apply Ana Lopez/ANA", "disconnect 1001a688"]);
  });

  it("refuses a different radio", async () => {
    const log: string[] = [];
    await assert.rejects(
      applyProfileToRadio(peer, 0x1001a688, setup.profile, () => undefined, { makeTransport: () => fakeRadio(log, 0x2002a688, setUpSettings()), ...fast }),
      /different radio/,
    );
    assert.ok(!log.some((line) => line.startsWith("apply")));
  });
});

it("a scanned radio's name is filled in when a later packet carries it", () => {
  let peers = addPeer([], { deviceId: "a", name: "Meshtastic" });
  peers = addPeer(peers, { deviceId: "a", name: "AB12_a688" });
  assert.deepEqual(peers, [{ deviceId: "a", name: "AB12_a688" }]);
  // A later packet without a name does not undo it.
  assert.equal(addPeer(peers, { deviceId: "a", name: "Meshtastic" }), peers);
  assert.equal(peerForNode(peers, 0x1001a688)?.deviceId, "a");
});

describe("findRadios", () => {
  /** A radio connection whose node number depends on which device it reaches. */
  function radioByDevice(log: string[], ids: Record<string, number>): BleTransport {
    let listener: ((event: BleEvent) => void) | null = null;
    return {
      async connect(_remembered: boolean, target?: BlePeer) {
        log.push(`probe ${target!.deviceId}`);
        const id = ids[target!.deviceId];
        if (id == null) throw new Error("Device not found");
        listener?.({ type: "my-node", id });
        listener?.({ type: "radio-ready", settings: setUpSettings() });
      },
      async disconnect() { /* closed */ },
      async writeCommand() { /* not used */ },
      subscribe(next) {
        listener = next;
        return () => { listener = null; };
      },
    } as BleTransport;
  }

  it("matches by name ending, then connects to unnamed radios to read their numbers, skipping the leader", async () => {
    const store = new Map<string, string>();
    Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } });
    const log: string[] = [];
    const ids = { lead: 0x10010001, plain: 0x2002b799, gone: 0x44440000, named: 0x3003c0de };
    const peers: BlePeer[] = [
      { deviceId: "gone", name: "Meshtastic" },
      { deviceId: "lead", name: "LEAD_0001" },
      { deviceId: "named", name: "XY_c0de" },
      { deviceId: "plain", name: "Meshtastic" },
    ];
    const probed: string[] = [];
    const found = await findRadios(peers, [0x2002b799, 0x3003c0de], ["lead"], (peer) => probed.push(peer.deviceId),
      { makeTransport: () => radioByDevice(log, ids) });
    assert.equal(found.get(0x3003c0de)?.deviceId, "named");
    assert.equal(found.get(0x2002b799)?.deviceId, "plain");
    assert.deepEqual(probed, ["gone", "plain"]);

    // Next time the remembered device is used, with no connecting.
    probed.length = 0;
    const again = await findRadios([{ deviceId: "plain", name: "Meshtastic" }], [0x2002b799], [], (peer) => probed.push(peer.deviceId),
      { makeTransport: () => radioByDevice(log, ids) });
    assert.equal(again.get(0x2002b799)?.deviceId, "plain");
    assert.deepEqual(probed, []);
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });
});

describe("nodeForPeer", () => {
  it("finds a scanned radio's node by the ending of its Bluetooth name", () => {
    const ids = [0x1001a688, 0x2002b799];
    assert.equal(nodeForPeer({ deviceId: "x", name: "ANA_b799" }, ids), 0x2002b799);
    assert.equal(nodeForPeer({ deviceId: "y", name: "Meshtastic" }, ids), undefined);
  });
});
