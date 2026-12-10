"use client";

import { useEffect, useState } from "react";
import { applyToRadio, confirmRadio, setUpRadiosInTurn, type OtherSetupStep } from "@/lib/ble/setup-other";
import type { BlePeer } from "@/lib/ble/transport";
import { validateSetup, type MeshProfile, type RadioSetup } from "@/lib/meshtastic/setup";
import { SETUP_STATUS_EVENT, readGroupProfile, recordSetupStatus } from "./radio-setup";
import { selectOnFocus } from "./select-on-focus";
import { Busy, Spinner } from "./spinner";

type RowStatus =
  | { kind: "idle" }
  | { kind: "busy"; step: OtherSetupStep }
  | { kind: "done"; confirmed: boolean }
  | { kind: "error"; message: string };

const STEP_TEXT: Record<OtherSetupStep, string> = {
  connecting: "Connecting…",
  applying: "Applying group setup…",
  restarting: "Restarting… connecting again as soon as it is back",
  checking: "Checking the settings…",
};

/**
 * A short name from a name: the first word's letters and digits, upper case, up to 4.
 * "Ana Lopez" gives "ANA", not the first 4 letters across both words.
 */
export function shortFrom(name: string): string {
  const firstWord = name.trim().split(/\s+/).find((word) => /[A-Za-z0-9]/.test(word)) ?? "";
  return firstWord.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase();
}

/**
 * Set up nearby radios other than the connected one, each over a short second Bluetooth
 * connection, so the connected radio stays connected. Each radio gets the group setup with
 * the name typed for it, is checked after it restarts, and is added to the group.
 */
export function SetUpRadios({
  peers, scanning, connectedPeerId, onScan, onAdded, apply = applyToRadio, confirm = confirmRadio, groupProfile,
  title = "Set up radios",
  intro = "Give each nearby radio a name and set it up without disconnecting. The connected radio stays connected. Keep each radio near the phone.",
  empty, showFind = true, currentName,
}: {
  peers: BlePeer[];
  scanning: boolean;
  /** The connected radio's Bluetooth id. It is set up with the panel below, not here. */
  connectedPeerId: string | null;
  onScan: () => void;
  /** Called with the radio's node number and its new name once its setup is confirmed. */
  onAdded: (nodeId: number, name: string) => void;
  /** Preview only: stand-ins for writing to and checking a radio. */
  apply?: typeof applyToRadio;
  confirm?: typeof confirmRadio;
  /** Preview only: sample group settings instead of the ones saved on this phone. */
  groupProfile?: MeshProfile;
  title?: string;
  intro?: string;
  /** Shown when there are no radios to list. */
  empty?: string;
  /** False when the radios were already chosen, as in the setup steps. */
  showFind?: boolean;
  /** The radio's current name, when known, so it is filled in and can be kept without retyping. */
  currentName?: (peer: BlePeer) => string | undefined;
}) {
  // The group profile is saved on this phone. Read it after the page loads, and again whenever a
  // radio's setup is recorded: setting up the first radio is what creates it.
  const [profile, setProfile] = useState<MeshProfile | null | undefined>(undefined);
  useEffect(() => {
    const read = () => setProfile(groupProfile ?? readGroupProfile());
    read();
    window.addEventListener(SETUP_STATUS_EVENT, read);
    return () => window.removeEventListener(SETUP_STATUS_EVENT, read);
  }, [groupProfile]);
  const [names, setNames] = useState<Record<string, { name: string; shortName: string; shortEdited: boolean }>>({});
  const [status, setStatus] = useState<Record<string, RowStatus>>({});
  const [runningAll, setRunningAll] = useState(false);

  const rows = peers.filter((peer) => peer.deviceId !== connectedPeerId);
  const busy = Object.values(status).some((item) => item.kind === "busy");

  /** What a row starts with: the radio's current name, and its short name from its Bluetooth name. */
  function initial(peer: BlePeer) {
    const name = currentName?.(peer) ?? "";
    const fromBle = /^([A-Za-z0-9]{1,4})_[0-9a-f]{4}$/i.exec(peer.name)?.[1];
    const shortName = fromBle && fromBle.toLowerCase() !== "mesh" ? fromBle.toUpperCase() : shortFrom(name);
    return { name, shortName, shortEdited: false };
  }

  function entry(peer: BlePeer) {
    return names[peer.deviceId] ?? initial(peer);
  }

  function setName(peer: BlePeer, name: string) {
    setNames((current) => {
      const old = current[peer.deviceId] ?? initial(peer);
      return { ...current, [peer.deviceId]: { ...old, name, shortName: old.shortEdited ? old.shortName : shortFrom(name) } };
    });
  }

  function setShort(peer: BlePeer, shortName: string) {
    setNames((current) => ({ ...current, [peer.deviceId]: { ...entry(peer), shortName: shortName.toUpperCase(), shortEdited: true } }));
  }

  const show = (peer: BlePeer, row: RowStatus) => setStatus((current) => ({ ...current, [peer.deviceId]: row }));

  /** The setup for a row, or null (with the reason shown on the row) if it cannot be set up yet. */
  function prepare(peer: BlePeer): RadioSetup | null {
    const group = groupProfile ?? readGroupProfile();
    if (!group) return null;
    const { name, shortName } = entry(peer);
    const setup: RadioSetup = { profile: group, name: name.trim(), shortName };
    try {
      validateSetup(setup);
      return setup;
    } catch (error) {
      show(peer, { kind: "error", message: (error as Error).message });
      return null;
    }
  }

  /** Write the setup to a radio. True once written; the radio then restarts. */
  async function write(peer: BlePeer, setup: RadioSetup): Promise<boolean> {
    show(peer, { kind: "busy", step: "connecting" });
    try {
      await apply(peer, setup, (step) => show(peer, { kind: "busy", step }));
      return true;
    } catch (error) {
      show(peer, { kind: "error", message: error instanceof Error ? error.message : "Setup failed. Keep the radio near the phone and try again." });
      return false;
    }
  }

  /** Reach the radio again after its restart, check it, and add it to the group if it matches. */
  async function check(peer: BlePeer, setup: RadioSetup): Promise<void> {
    try {
      const result = await confirm(peer, setup, (step) => show(peer, { kind: "busy", step }));
      recordSetupStatus(result.nodeId, result.confirmed, setup.profile);
      if (result.confirmed) onAdded(result.nodeId, setup.name);
      show(peer, { kind: "done", confirmed: result.confirmed });
    } catch (error) {
      show(peer, { kind: "error", message: error instanceof Error ? error.message : "Could not check the radio after setup." });
    }
  }

  async function setUp(peer: BlePeer) {
    const setup = prepare(peer);
    if (setup && await write(peer, setup)) await check(peer, setup);
  }

  /**
   * Every row with a name that is not already set up. Writes go one radio at a time; each radio's
   * restart and check overlap with the next radio's write.
   */
  async function setUpAll() {
    setRunningAll(true);
    try {
      const jobs: Array<{ peer: BlePeer; setup: RadioSetup }> = [];
      for (const peer of rows) {
        const row = status[peer.deviceId];
        if (row?.kind === "done" && row.confirmed) continue;
        if (!entry(peer).name.trim()) {
          show(peer, { kind: "error", message: "Add a name first." });
          continue;
        }
        const setup = prepare(peer);
        if (setup) jobs.push({ peer, setup });
      }
      await setUpRadiosInTurn(jobs, ({ peer, setup }) => write(peer, setup), ({ peer, setup }) => check(peer, setup));
    } finally {
      setRunningAll(false);
    }
  }

  if (profile === undefined) return null;

  return (
    <section className="panel">
      <h2>{title}</h2>
      {!profile ? (
        <p>Set up the leader first: connect it and apply the group setup. That creates the group&apos;s channel and key, which every other radio then gets here.</p>
      ) : (
        <>
          <p>{intro}</p>
          {showFind && <button className="secondary" disabled={scanning || busy || runningAll} onClick={onScan}>
            <Busy active={scanning}>{scanning ? "Looking…" : "Find radios"}</Busy>
          </button>}
          {rows.length === 0 && !scanning && <p>{empty ?? "No other radios found yet. Turn them on and tap Find radios."}</p>}
          {rows.map((peer) => {
            const row = status[peer.deviceId] ?? { kind: "idle" };
            const { name, shortName } = entry(peer);
            const rowBusy = row.kind === "busy";
            return (
              <div key={peer.deviceId} className="setup-row">
                <strong>{peer.name}</strong>
                <div className="setup-row-fields">
                  <label>Name
                    <input value={name} maxLength={39} disabled={rowBusy} placeholder="e.g. Ana" onFocus={selectOnFocus}
                      onChange={(event) => setName(peer, event.target.value)} />
                  </label>
                  <label>Short
                    <input value={shortName} maxLength={4} disabled={rowBusy} placeholder="ANA" className="short-input" onFocus={selectOnFocus}
                      onChange={(event) => setShort(peer, event.target.value)} />
                  </label>
                  <button disabled={busy || runningAll || !name.trim()} onClick={() => void setUp(peer)}>
                    <Busy active={rowBusy}>{rowBusy ? "Working…" : "Set up"}</Busy>
                  </button>
                </div>
                {row.kind === "busy" && <p role="status" className="working"><Spinner />{STEP_TEXT[row.step]}</p>}
                {row.kind === "done" && (
                  <p className={row.confirmed ? "okay" : "danger"} role="status">
                    {row.confirmed ? "✓ Set up · added to the group"
                      : "Applied, but the check did not match. Connect to this radio to see its settings."}
                  </p>
                )}
                {row.kind === "error" && <p className="danger" role="status">{row.message}</p>}
              </div>
            );
          })}
          {rows.length > 1 && (
            <div className="actions setup-all">
              <button disabled={busy || runningAll} onClick={() => void setUpAll()}>
                <Busy active={runningAll}>{runningAll ? "Setting up…" : `Set up all ${rows.length}`}</Busy>
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
