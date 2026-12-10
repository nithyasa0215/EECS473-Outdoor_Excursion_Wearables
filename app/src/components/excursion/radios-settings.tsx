"use client";

import { Capacitor } from "@capacitor/core";
import { useEffect, useState } from "react";
import { batteryLabel, isLowBattery, type BatteryReading } from "@/lib/battery";
import type { BlePeer } from "@/lib/ble/transport";
import { findRadios, peerForNode, renameOtherRadio, type OtherSetupStep } from "@/lib/ble/setup-other";
import { validateName } from "@/lib/meshtastic/setup";
import { shortFrom } from "./set-up-radios";
import { selectOnFocus } from "./select-on-focus";
import { Spinner } from "./spinner";
import type { useExcursion } from "./use-excursion";

const nodeName = (id: number) => `!${id.toString(16).padStart(8, "0")}`;

/** What the Radios pages know about one radio in the group. */
export interface GroupRadio {
  id: number;
  name: string | undefined;
  leader: boolean;
  heardAt: number | null | undefined;
  battery: BatteryReading | undefined;
}

function ago(at: number, now: number) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

/** Every radio in the group, leader first. Each row opens that radio's page. */
export function RadiosList({ radios, connectedId, open }: {
  radios: GroupRadio[];
  connectedId: number | null;
  open: (id: number) => void;
}) {
  if (radios.length === 0) return <section className="panel"><p>No radios in the group yet. Add them from the Connect steps.</p></section>;
  return (
    <ul className="settings-list">
      {radios.map((radio) => (
        <li key={radio.id}>
          <button className="settings-row" onClick={() => open(radio.id)}>
            <span className="row-icon" style={{ background: radio.leader ? "#16a34a" : "#0ea5e9" }} aria-hidden="true">
              {radio.leader ? "★" : "●"}
            </span>
            <span className="row-label">{radio.name ?? nodeName(radio.id)}
              <small className="row-sub">{radio.leader ? "Leader" : "Follower"}{radio.id === connectedId ? " · Connected" : ""}</small>
            </span>
            {radio.battery && <span className={`row-value${isLowBattery(radio.battery) ? " battery-low" : ""}`}>{batteryLabel(radio.battery)}</span>}
            <span className="chevron" aria-hidden="true">›</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const RENAME_STEPS: Record<OtherSetupStep | "finding", string> = {
  finding: "Looking for this radio nearby…",
  connecting: "Connecting…",
  applying: "Saving the new name…",
  restarting: "The radio is restarting to apply it…",
  checking: "Checking the new name…",
};

type RenameStatus =
  | { kind: "idle" }
  | { kind: "busy"; step: OtherSetupStep | "finding" }
  | { kind: "done"; message: string }
  | { kind: "error"; message: string };

/**
 * One radio: its battery, when it was last heard and its ID, with Rename and Remove. Rename writes
 * the name to the radio itself: directly for the connected radio, otherwise over a short second
 * Bluetooth connection while it is near the phone. Either way the radio restarts to apply it.
 */
export function RadioPage({ radio, app, connectedId, knownPeers, onRenamed, onRemove }: {
  radio: GroupRadio;
  app: ReturnType<typeof useExcursion>;
  connectedId: number | null;
  /** Radios matched to their IDs earlier, during the Connect steps. */
  knownPeers: ReadonlyMap<number, BlePeer>;
  onRenamed: (id: number, name: string) => void;
  onRemove: (id: number) => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  const [name, setName] = useState(radio.name ?? "");
  const [shortName, setShortName] = useState(() => shortFrom(radio.name ?? ""));
  const [shortEdited, setShortEdited] = useState(false);
  const [status, setStatus] = useState<RenameStatus>({ kind: "idle" });
  const connected = radio.id === connectedId;
  const busy = status.kind === "busy";
  const changed = name.trim() !== (radio.name ?? "");

  async function rename() {
    const newName = name.trim();
    try {
      validateName(newName, shortName);
    } catch (error) {
      setStatus({ kind: "error", message: (error as Error).message });
      return;
    }
    try {
      if (connected) {
        setStatus({ kind: "busy", step: "applying" });
        await app.rename(newName, shortName);
        onRenamed(radio.id, newName);
        setStatus({ kind: "done", message: "Saved. The radio restarts to apply the name, then reconnects." });
        return;
      }
      if (!Capacitor.isNativePlatform()) {
        setStatus({ kind: "error", message: "Renaming another radio needs the Excursion app on a phone or Mac." });
        return;
      }
      let peer = peerForNode(app.peers, radio.id);
      if (!peer) {
        setStatus({ kind: "busy", step: "finding" });
        const scanned = await app.lookForDevices();
        const known = knownPeers.get(radio.id);
        const nearby = known && !scanned.some((item) => item.deviceId === known.deviceId) ? [...scanned, known] : scanned;
        peer = (await findRadios(nearby, [radio.id], app.connectedPeer ? [app.connectedPeer.deviceId] : [], () => undefined)).get(radio.id);
      }
      if (!peer) {
        setStatus({ kind: "error", message: "Could not find this radio nearby. Turn it on, bring it near the phone, and try again." });
        return;
      }
      const result = await renameOtherRadio(peer, radio.id, newName, shortName, (step) => setStatus({ kind: "busy", step }));
      onRenamed(radio.id, newName);
      setStatus(result.confirmed
        ? { kind: "done", message: "✓ Renamed. The group sees the new name once the radio announces it." }
        : { kind: "error", message: "The name was sent, but the radio reported a different name after restarting. Try again." });
    } catch (error) {
      setStatus({ kind: "error", message: error instanceof Error ? error.message : "Could not rename the radio. Try again." });
    }
  }

  return (
    <>
      <section className="panel">
        <dl className="detail-list">
          <dt>Role</dt>
          <dd>{radio.leader ? "Leader" : "Follower"}{connected ? " · Connected" : ""}</dd>
          <dt>Battery</dt>
          <dd className={isLowBattery(radio.battery) ? "danger" : undefined}>{radio.battery
            ? <><span className="nowrap">{batteryLabel(radio.battery)}</span>{isLowBattery(radio.battery) && " · low"}
              {radio.battery.voltage ? ` · ${radio.battery.voltage.toFixed(2)} V` : ""} · {ago(radio.battery.at, now)}</>
            : "No report yet (sent every 2 min once set up)"}</dd>
          <dt>Last heard</dt>
          <dd>{connected ? "Connected now" : radio.heardAt != null
            ? `${ago(radio.heardAt, now)} (${new Date(radio.heardAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})`
            : "Not heard yet"}</dd>
          <dt>Radio ID</dt>
          <dd>{nodeName(radio.id)}</dd>
        </dl>
      </section>

      <h2 className="settings-group-title">Rename</h2>
      <section className="panel">
        <form className="setup-row-fields rename-form" onSubmit={(event) => { event.preventDefault(); void rename(); }}>
          <label>Name
            <input value={name} maxLength={39} disabled={busy} placeholder="e.g. Ana" onFocus={selectOnFocus}
              onChange={(event) => {
                setName(event.target.value);
                if (!shortEdited) setShortName(shortFrom(event.target.value));
              }} />
          </label>
          <label>Short
            <input value={shortName} maxLength={4} disabled={busy} className="short-input" placeholder="ANA" onFocus={selectOnFocus}
              onChange={(event) => { setShortName(event.target.value.toUpperCase()); setShortEdited(true); }} />
          </label>
          <button disabled={busy || app.busy || !name.trim() || (!changed && !shortEdited)}>
            {busy ? <><Spinner />Saving…</> : "Save name"}
          </button>
        </form>
        <p>{connected
          ? "Saved on the radio. It restarts for a moment to apply the name."
          : "Saved on the radio over Bluetooth, so keep it near the phone. The leader stays connected."}</p>
        {status.kind === "busy" && <p className="working" role="status"><Spinner />{RENAME_STEPS[status.step]}</p>}
        {status.kind === "done" && <p className="okay" role="status">{status.message}</p>}
        {status.kind === "error" && <p className="danger" role="status">{status.message}</p>}
      </section>

      {!radio.leader && (
        <section className="panel">
          <button className="secondary danger-button" disabled={busy} onClick={() => onRemove(radio.id)}>Remove from group</button>
          <p>The radio keeps its settings. Add it again from the Connect steps.</p>
        </section>
      )}
    </>
  );
}
