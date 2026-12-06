"use client";

import { Capacitor } from "@capacitor/core";
import { useEffect, useState } from "react";
import { applyProfileToRadio, confirmRadio, findRadios, setUpRadiosInTurn, type OtherSetupStep } from "@/lib/ble/setup-other";
import type { BlePeer } from "@/lib/ble/transport";
import { presets, presetsForRegion, regions, validProfile, type MeshProfile, type RadioSetup } from "@/lib/meshtastic/setup";
import { SETUP_STATUS_EVENT, radioSetupStatus, readGroupProfile, recordSetupStatus, saveGroupProfile } from "./radio-setup";
import type { GroupRadio } from "./radios-settings";
import { Spinner } from "./spinner";
import type { useExcursion } from "./use-excursion";

const nodeName = (id: number) => `!${id.toString(16).padStart(8, "0")}`;
const LEADER_GIVE_UP_MS = 90_000;

type RowStatus =
  | { kind: "busy"; text: string }
  | { kind: "done" }
  | { kind: "error"; message: string };

const STEP_TEXT: Record<OtherSetupStep, string> = {
  connecting: "Connecting…",
  applying: "Applying…",
  restarting: "Restarting…",
  checking: "Checking…",
};

type Phase = "edit" | "followers" | "decide" | "leader" | "done";

/**
 * Change the group's channel, region or range preset for every radio. Followers go first, each
 * over a short second Bluetooth connection while the leader stays connected; the leader goes
 * last, since it restarts and the phone reconnects to it. A follower that cannot be reached would
 * be cut off from the group, so the leader waits for a Retry or an explicit Continue.
 */
export function GroupSettingsPage({ app, radios, leaderId, connectedId, knownPeers, onRunning }: {
  app: ReturnType<typeof useExcursion>;
  radios: GroupRadio[];
  leaderId: number | null;
  connectedId: number | null;
  /** Radios matched to their IDs earlier, during the Connect steps. */
  knownPeers: ReadonlyMap<number, BlePeer>;
  /** Told whether radios are being updated, so the page stays open in the background meanwhile. */
  onRunning: (running: boolean) => void;
}) {
  const [current] = useState<MeshProfile | null>(readGroupProfile);
  const [channel, setChannel] = useState(current?.channel ?? "");
  const [region, setRegion] = useState<MeshProfile["region"]>(current?.region ?? "US");
  const [preset, setPreset] = useState<MeshProfile["preset"]>(current?.preset ?? "LONG_TURBO");
  const [phase, setPhase] = useState<Phase>("edit");
  const [rows, setRows] = useState<Record<number, RowStatus>>({});
  const [notice, setNotice] = useState("");
  const [next, setNext] = useState<MeshProfile | null>(null);
  const [leaderSince, setLeaderSince] = useState(0);
  // Re-render when the leader's setup is confirmed after it reconnects.
  const [, setSeen] = useState(0);
  useEffect(() => {
    const bump = () => setSeen((value) => value + 1);
    window.addEventListener(SETUP_STATUS_EVENT, bump);
    return () => window.removeEventListener(SETUP_STATUS_EVENT, bump);
  }, []);

  const leader = radios.find((radio) => radio.leader);
  const followers = radios.filter((radio) => !radio.leader);
  const show = (id: number, row: RowStatus) => setRows((previous) => ({ ...previous, [id]: row }));
  const leaderConnected = leaderId != null && connectedId === leaderId && app.state.radioSettings != null;
  const failed = followers.filter((radio) => rows[radio.id]?.kind === "error");
  const working = phase === "followers" || phase === "leader";
  // Followers that missed an earlier change and still have old settings.
  const behind = followers.filter((radio) => {
    const status = radioSetupStatus(radio.id);
    return status === "stale" || status === "needs";
  });
  useEffect(() => onRunning(working), [onRunning, working]);

  // The leader is done once it is back, connected, and reports the new settings.
  const leaderBack = phase === "leader" && leaderId != null && app.state.connection === "connected" && radioSetupStatus(leaderId) === "ok";
  useEffect(() => {
    if (!leaderBack || leaderId == null) return;
    show(leaderId, { kind: "done" });
    setPhase("done");
  }, [leaderBack, leaderId]);
  useEffect(() => {
    if (phase !== "leader" || leaderId == null) return;
    const timer = window.setTimeout(() => show(leaderId, {
      kind: "error", message: "The leader did not come back with the new settings. Reconnect to it, then check Settings → Radio settings.",
    }), Math.max(0, leaderSince + LEADER_GIVE_UP_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [leaderId, leaderSince, phase]);

  async function start() {
    if (!current) return;
    const profile: MeshProfile = { ...current, channel: channel.trim(), region, preset };
    if (!validProfile(profile)) {
      setNotice("Use 1–11 letters, digits, hyphens or underscores for the channel, and pick a range for your region.");
      return;
    }
    const unchanged = profile.channel === current.channel && profile.region === current.region && profile.preset === current.preset;
    if (unchanged && behind.length === 0) {
      setNotice("Nothing changed, and every follower already has these settings.");
      return;
    }
    setNotice("");
    setNext(profile);
    setRows({});
    // Same settings: only the followers that missed them need them.
    await updateFollowers(profile, unchanged ? behind : followers);
  }

  async function updateFollowers(profile: MeshProfile, targets: GroupRadio[]) {
    setPhase("followers");
    if (targets.length > 0 && !Capacitor.isNativePlatform()) {
      for (const radio of targets) show(radio.id, { kind: "error", message: "Needs the Excursion app on a phone or Mac." });
      setPhase("decide");
      return;
    }
    // A fresh scan each time: the list from earlier may hold radios that have since moved away.
    for (const radio of targets) show(radio.id, { kind: "busy", text: "Looking for radios nearby…" });
    const scanned = await app.lookForDevices();
    const skip = app.connectedPeer ? [app.connectedPeer.deviceId] : [];
    // Radios matched during the Connect steps count as seen, in case the scan missed them.
    const nearby = [...scanned, ...targets.flatMap((radio) => {
      const known = knownPeers.get(radio.id);
      return known && !scanned.some((peer) => peer.deviceId === known.deviceId) ? [known] : [];
    })];
    const found = await findRadios(nearby, targets.map((radio) => radio.id), skip, (peer) => {
      for (const radio of targets) show(radio.id, { kind: "busy", text: `Checking which radio ${peer.name} is…` });
    });
    const seen = scanned.filter((peer) => !skip.includes(peer.deviceId)).map((peer) => peer.name);
    const jobs: Array<{ radio: GroupRadio; peer: BlePeer }> = [];
    for (const radio of targets) {
      const peer = found.get(radio.id);
      if (peer) {
        jobs.push({ radio, peer });
        show(radio.id, { kind: "busy", text: "Waiting for its turn…" });
      } else {
        show(radio.id, { kind: "error", message: `Not found nearby (${seen.length > 0 ? `saw ${seen.join(", ")}` : "no other radios seen"}). `
          + "Turn it on, bring it near the phone, and close any other app connected to it, like the Meshtastic app." });
      }
    }
    const written = new Map<number, RadioSetup>();
    const done = new Set<number>();
    await setUpRadiosInTurn(jobs, async ({ radio, peer }) => {
      try {
        written.set(radio.id, await applyProfileToRadio(peer, radio.id, profile, (step) => show(radio.id, { kind: "busy", text: STEP_TEXT[step] })));
        return true;
      } catch (error) {
        show(radio.id, { kind: "error", message: error instanceof Error ? error.message : "Could not update this radio." });
        return false;
      }
    }, async ({ radio, peer }) => {
      try {
        const result = await confirmRadio(peer, written.get(radio.id)!, (step) => show(radio.id, { kind: "busy", text: STEP_TEXT[step] }));
        recordSetupStatus(result.nodeId, result.confirmed, profile);
        if (result.confirmed) {
          done.add(radio.id);
          show(radio.id, { kind: "done" });
        } else {
          show(radio.id, { kind: "error", message: "Sent, but the radio reported different settings after restarting." });
        }
      } catch (error) {
        show(radio.id, { kind: "error", message: error instanceof Error ? error.message : "Could not check this radio." });
      }
    });
    if (!targets.every((radio) => done.has(radio.id))) setPhase("decide");
    // The leader already has these settings when only followers that missed them were updated.
    else if (leaderId != null && sameProfile(profile, readGroupProfile()) && radioSetupStatus(leaderId) === "ok") setPhase("done");
    else await updateLeader(profile);
  }

  async function updateLeader(profile: MeshProfile) {
    const settings = app.state.radioSettings;
    if (leaderId == null || !settings) {
      setPhase("decide");
      setNotice("Connect to the leader to finish.");
      return;
    }
    setPhase("leader");
    setLeaderSince(Date.now());
    show(leaderId, { kind: "busy", text: "Applying…" });
    // Saved on this phone first, so the leader is checked against the new settings when it is back.
    saveGroupProfile(profile);
    try {
      await app.applySetup({ profile, name: settings.name, shortName: settings.shortName });
      show(leaderId, { kind: "busy", text: "Restarting… the phone reconnects when it is back" });
    } catch (error) {
      show(leaderId, { kind: "error", message: error instanceof Error ? error.message : "Could not update the leader." });
    }
  }

  if (!current) return <section className="panel"><p>Set up the leader first, from the Connect steps. That creates the group settings.</p></section>;
  if (!leaderConnected && phase === "edit") {
    return <section className="panel"><p>Connect to the leader to change the group settings: Settings → Connection, or the Connect steps.</p></section>;
  }

  return (
    <>
      <section className="panel">
        <form className="setup-form" onSubmit={(event) => { event.preventDefault(); void start(); }}>
          <label>Private channel<input required value={channel} maxLength={11} disabled={phase !== "edit"}
            onChange={(event) => setChannel(event.target.value)} /></label>
          <label>Radio region<select value={region} disabled={phase !== "edit"} onChange={(event) => {
            const value = event.target.value as MeshProfile["region"];
            setRegion(value);
            if (!presetsForRegion(value).some(([item]) => item === preset)) setPreset(value === "US" ? "LONG_TURBO" : "LONG_FAST");
          }}>
            {regions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Radio range preset<select value={preset} disabled={phase !== "edit"} onChange={(event) => setPreset(event.target.value as MeshProfile["preset"])}>
            {presetsForRegion(region).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <p>Now: {current.channel} · {regions.find(([value]) => value === current.region)?.[1]} · {presets.find(([value]) => value === current.preset)?.[1]}.
            Radios only hear each other with the same settings, so this updates every radio: followers first, each over Bluetooth while
            it is near the phone, then the leader. Keep all of them on and close by. The private key stays the same.</p>
          {phase === "edit" && behind.length > 0 && (
            <p className="danger">{behind.length === 1 ? "1 follower still has" : `${behind.length} followers still have`} older
              settings: {behind.map((radio) => radio.name ?? nodeName(radio.id)).join(", ")}. Apply without changes to update only
              {behind.length === 1 ? " it" : " them"}.</p>
          )}
          {phase === "edit" && <button disabled={app.busy}>{sameProfile({ ...current, channel: channel.trim(), region, preset }, current) && behind.length > 0
            ? `Update ${behind.length === 1 ? "1 follower" : `${behind.length} followers`}` : `Apply to all ${radios.length} radios`}</button>}
        </form>
        {notice && <p className="danger" role="status">{notice}</p>}
      </section>

      {phase !== "edit" && (
        <ul className="settings-list">
          {[...followers, ...(leader ? [leader] : [])].map((radio) => {
            const row = rows[radio.id];
            return (
              <li key={radio.id} className="progress-row">
                <span className="row-label">{radio.name ?? nodeName(radio.id)}
                  <small className="row-sub">{radio.leader ? "Leader · updated last" : "Follower"}</small></span>
                <span className={`row-value${row?.kind === "error" ? " battery-low" : ""}`}>
                  {row?.kind === "busy" ? <><Spinner />{row.text}</>
                    : row?.kind === "done" ? "✓ Updated"
                    : row?.kind === "error" ? row.message
                    : "Waiting"}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {phase === "decide" && next && (
        <section className="panel">
          <p className="danger">{failed.length} {failed.length === 1 ? "follower was" : "followers were"} not updated. If you
            continue, {failed.length === 1 ? "it" : "they"} can no longer hear the group until set up again.</p>
          <div className="actions">
            <button disabled={working || app.busy} onClick={() => void updateFollowers(next, failed)}>Retry {failed.length === 1 ? "it" : "them"}</button>
            <button className="secondary" disabled={working || app.busy || !leaderConnected} onClick={() => void updateLeader(next)}>Continue with the leader</button>
          </div>
        </section>
      )}
      {phase === "leader" && app.state.connection !== "connected" && app.state.connection !== "reconnecting" && app.rememberedName && (
        <section className="panel">
          <button disabled={app.busy} onClick={() => void app.connectBeacon(true)}>Reconnect {app.rememberedName}</button>
        </section>
      )}
      {phase === "done" && <p className="okay panel" role="status">✓ Every radio now uses {next?.channel} · {presets.find(([value]) => value === next?.preset)?.[1]}.</p>}
    </>
  );
}

function sameProfile(a: MeshProfile, b: MeshProfile | null): boolean {
  return b != null && a.channel === b.channel && a.region === b.region && a.preset === b.preset;
}

/** Choose which radio in the group is the leader. The others become followers. */
export function LeaderPage({ radios, leaderId, busy, onChoose }: {
  radios: GroupRadio[];
  leaderId: number | null;
  busy: boolean;
  onChoose: (id: number) => void;
}) {
  const [choice, setChoice] = useState<number | null>(leaderId);
  const chosen = radios.find((radio) => radio.id === choice);
  return (
    <>
      <ul className="settings-list" role="radiogroup" aria-label="Leader">
        {radios.map((radio) => (
          <li key={radio.id}>
            <label className="settings-row">
              <input type="radio" className="leader-choice" name="leader" checked={choice === radio.id} onChange={() => setChoice(radio.id)} />
              <span className="row-label">{radio.name ?? nodeName(radio.id)}
                <small className="row-sub">{radio.leader ? "Leader now" : "Follower"}</small></span>
            </label>
          </li>
        ))}
      </ul>
      <section className="panel">
        <button disabled={busy || choice == null || choice === leaderId} onClick={() => choice != null && onChoose(choice)}>
          {chosen && choice !== leaderId ? `Make ${chosen.name ?? nodeName(chosen.id)} the leader` : "Choose a new leader"}
        </button>
        <p>The phone connects to the new leader and opens its dashboard; keep that radio near the phone. All radios already share
          the group settings, so none need setting up again.</p>
      </section>
    </>
  );
}
