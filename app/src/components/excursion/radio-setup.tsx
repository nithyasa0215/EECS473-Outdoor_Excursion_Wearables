"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { matchesSetup, presets, presetsForRegion, readConfiguredProfile, regions, validProfile, type MeshProfile, type RadioSetup } from "@/lib/meshtastic/setup";
import type { useExcursion } from "./use-excursion";
import { selectOnFocus } from "./select-on-focus";
import { Busy, Spinner } from "./spinner";

const PROFILE_KEY = "excursion-private-mesh";
export const LEADER_KEY = "excursion-primary-leader";

/** The group's saved channel, key, region and preset, or null before the first radio is set up. */
export function readGroupProfile(): MeshProfile | null {
  return readProfile();
}

function readProfile(): MeshProfile | null {
  try {
    const saved = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "null") as MeshProfile | null;
    return saved && validProfile(saved) ? saved : null;
  } catch {
    return null;
  }
}

/** Group settings as one string, so a radio set up with older settings shows as needing setup again. */
function fingerprint(profile: MeshProfile): string {
  let hash = 0;
  for (const byte of profile.key) hash = (hash * 31 + byte) >>> 0;
  return `${profile.channel}|${profile.region}|${profile.preset}|${hash.toString(16)}`;
}

const statusKey = (nodeId: number) => `excursion-radio-status-${nodeId}`;
export const SETUP_STATUS_EVENT = "excursion-setup-status";
/** Sent when the group's channel, region or preset saved on this phone changes. */
const PROFILE_EVENT = "excursion-group-profile";

/** Save new group settings on this phone, for every radio set up from now on. */
export function saveGroupProfile(profile: MeshProfile): void {
  localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  window.dispatchEvent(new Event(PROFILE_EVENT));
}

/** Save what a setup check found for a radio, as the setup panel does for the connected one. */
export function recordSetupStatus(nodeId: number, ok: boolean, profile: MeshProfile | null): void {
  try {
    const record = JSON.stringify({ ok, fingerprint: ok && profile ? fingerprint(profile) : null });
    if (localStorage.getItem(statusKey(nodeId)) === record) return;
    localStorage.setItem(statusKey(nodeId), record);
    window.dispatchEvent(new Event(SETUP_STATUS_EVENT));
  } catch {
    /* storage unavailable: the checklist just shows the radio as not checked */
  }
}

/**
 * What this phone last saw of a radio's setup: "ok" (matched the group), "stale" (matched older
 * group settings), "needs" (not set up), or null (never checked by this phone).
 */
export function radioSetupStatus(nodeId: number): "ok" | "stale" | "needs" | null {
  try {
    const saved = JSON.parse(localStorage.getItem(statusKey(nodeId)) ?? "null") as
      { ok: boolean; fingerprint: string | null } | null;
    if (!saved) return null;
    if (!saved.ok) return "needs";
    const profile = readProfile();
    return profile && saved.fingerprint !== fingerprint(profile) ? "stale" : "ok";
  } catch {
    return null;
  }
}

export function RadioSetupPanel({ app, nodeId, children, settingsHost, choosesGroup = false }: {
  app: ReturnType<typeof useExcursion>;
  nodeId: number;
  /**
   * True for the leader, or before a leader is chosen: its setup picks the group's channel,
   * region and range. Other radios are locked to the group's saved settings so they can hear it.
   */
  choosesGroup?: boolean;
  children: ReactNode;
  /**
   * Where the radio settings of a set-up radio are shown: the Settings screen. The panel itself
   * stays mounted with the dashboard, so its state is kept while Settings is open.
   */
  settingsHost?: HTMLElement | null;
}) {
  const settings = app.state.radioSettings;
  const [profile, setProfile] = useState(readProfile);
  // Start from the group's saved settings, or the ones the radio already has.
  const [initial] = useState(() => profile ?? (app.state.radioSettings ? readConfiguredProfile(app.state.radioSettings) : null));
  const [channel, setChannel] = useState(initial?.channel ?? "Excursion");
  const [region, setRegion] = useState<MeshProfile["region"] | "">(initial?.region ?? "");
  const [preset, setPreset] = useState<MeshProfile["preset"]>(initial?.preset ?? "LONG_FAST");
  const [name, setName] = useState<string | null>(null);
  const [shortName, setShortName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [skipped, setSkipped] = useState(false);
  const expectedKey = `excursion-radio-setup-${nodeId}`;
  const radioName = name ?? settings?.name ?? "";
  const radioShortName = shortName ?? settings?.shortName ?? "";
  const existingProfile = settings && !profile ? readConfiguredProfile(settings) : null;
  const group = profile ?? existingProfile;
  const configured = Boolean(settings && group && matchesSetup(settings, {
    name: settings.name, shortName: settings.shortName, profile: group,
  }));
  const waitingForReadback = localStorage.getItem(expectedKey) === "pending";
  const showDashboard = configured || skipped;
  const lockedGroup = showDashboard || choosesGroup ? null : group;
  // The leader is changing settings that radios set up earlier already have.
  const changesGroup = choosesGroup && group != null && (channel !== group.channel || region !== group.region || preset !== group.preset);

  useEffect(() => {
    if (!settings) return;
    if (!profile) {
      const existing = readConfiguredProfile(settings);
      if (existing) localStorage.setItem(PROFILE_KEY, JSON.stringify(existing));
    }
    if (configured) localStorage.removeItem(expectedKey);
  }, [configured, expectedKey, profile, settings]);

  // Remember what was seen, for the setup checklist on the Connect screen. Runs only when the
  // result changes: `group` is rebuilt on every render, so compare its fingerprint instead.
  const hasSettings = settings != null;
  const seenPrint = configured && group ? fingerprint(group) : null;
  useEffect(() => {
    if (!hasSettings) return;
    try {
      const record = JSON.stringify({ ok: configured, fingerprint: seenPrint });
      if (localStorage.getItem(statusKey(nodeId)) === record) return;
      localStorage.setItem(statusKey(nodeId), record);
      window.dispatchEvent(new Event(SETUP_STATUS_EVENT));
    } catch {
      /* storage unavailable: the checklist just shows the radio as not checked */
    }
  }, [configured, hasSettings, nodeId, seenPrint]);

  async function apply() {
    if (busy) return;
    const next = lockedGroup ?? (region ? {
      channel, region, preset,
      key: group?.key ?? Array.from(crypto.getRandomValues(new Uint8Array(32))),
    } : null);
    if (!next) return;
    if (!validProfile(next)) {
      setNotice("Use 1–11 letters, digits, hyphens or underscores for the channel and select your region.");
      return;
    }
    const setup: RadioSetup = { profile: next, name: radioName, shortName: radioShortName };
    setBusy(true);
    setNotice("");
    try {
      // Keep the group key before starting so an interrupted setup can be retried with the same key.
      localStorage.setItem(PROFILE_KEY, JSON.stringify(next));
      setProfile(next);
      await app.applySetup(setup);
      localStorage.setItem(expectedKey, "pending");
      setNotice("Settings sent. Reconnect after the radio restarts to verify them.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Setup failed. Reconnect and try again.");
    } finally {
      setBusy(false);
    }
  }

  // Group radio settings in Settings can change the profile while this panel is open.
  useEffect(() => {
    const reread = () => setProfile(readProfile());
    window.addEventListener(PROFILE_EVENT, reread);
    return () => window.removeEventListener(PROFILE_EVENT, reread);
  }, []);

  const formSection = (
    <section className="panel">
        <h2>{showDashboard ? `Radio ${nodeId.toString(16).padStart(8, "0")}` : settings ? "Set up this radio" : <><Spinner />Reading radio settings…</>}</h2>
        {!showDashboard && settings && <p>Apply the same group setup to each radio once, including followers. Reconnect after the radio restarts to verify its settings.</p>}
        {settings && <ul className="gps-settings">
          <li>Radio GPS {settings.gpsMode === 1 ? "enabled" : "off"}</li>
          <li>Fixed position {settings.fixedPosition ? "on" : "off"}</li>
          <li>Group position sharing {settings.precision === 32 ? "full precision" : settings.precision ? "approximate" : "off"}</li>
          <li>GPS sampling {settings.gpsUpdateInterval ? `every ${settings.gpsUpdateInterval}s` : "radio default"}</li>
          <li>Mesh position interval {settings.positionInterval ? `${settings.positionInterval}s` : "radio default"}</li>
          <li>Smart position updates {settings.smartPosition ? "on" : "off"}</li>
          <li>Hop limit {settings.hopLimit}</li>
          <li>Battery reports {settings.batteryReports ? `every ${settings.batteryInterval}s over LoRa` : "off"}</li>
          {showDashboard && group && <>
            <li>Group channel {group.channel}</li>
            <li>Region {regions.find(([value]) => value === group.region)?.[1] ?? group.region}</li>
            <li>Range preset {presets.find(([value]) => value === group.preset)?.[1] ?? group.preset}</li>
          </>}
        </ul>}
        {showDashboard && <p>To change the channel, region or range, use Settings → Group radio settings, which updates every radio
          together. To rename a radio, use Settings → Radios.</p>}
        {settings && !showDashboard && <form className="setup-form" onSubmit={(event) => { event.preventDefault(); void apply(); }}>
          <label>Radio name<input required value={radioName} onFocus={selectOnFocus} onChange={(event) => setName(event.target.value)} maxLength={39} /></label>
          <label>Short name<input required value={radioShortName} onFocus={selectOnFocus} onChange={(event) => setShortName(event.target.value)}
            maxLength={4} pattern="[A-Za-z0-9]{1,4}" /></label>
          <label>Private channel<input required value={lockedGroup?.channel ?? channel} maxLength={11} readOnly={Boolean(lockedGroup)} onChange={(event) => setChannel(event.target.value)} /></label>
          <label>Radio region<select required value={lockedGroup?.region ?? region} disabled={Boolean(lockedGroup)} onChange={(event) => {
            const next = event.target.value as typeof region;
            setRegion(next);
            if ((next === "US" && !region) || !presetsForRegion(next).some(([value]) => value === preset)) {
              setPreset(next === "US" ? "LONG_TURBO" : "LONG_FAST");
            }
          }}>
            <option value="">Choose your region</option>
            {regions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Radio range preset<select value={lockedGroup?.preset ?? preset} disabled={Boolean(lockedGroup)} onChange={(event) => setPreset(event.target.value as typeof preset)}>
            {presetsForRegion(lockedGroup?.region ?? region).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {changesGroup ? <p className="danger">This changes the group&apos;s settings. Followers set up earlier keep the old settings and
            can&apos;t hear this leader until they are set up again in step 4 (they show as out of date there).</p>
            : !choosesGroup && group ? <p>These match the group&apos;s settings, so this radio can hear the leader. To change them for
              everyone, use Settings → Group radio settings.</p>
            : <p>After changing the preset, apply the same group setup to the leader and every follower so they can hear each other.</p>}
          <p>Excursion keeps one private key on this phone. Applying setup enables live GPS, turns fixed position off, and shares precise positions only on the private group channel.</p>
          <button disabled={busy || app.busy || app.state.connection !== "connected"}><Busy active={busy}>{busy ? "Applying…" : "Apply group setup"}</Busy></button>
        </form>}
        {!showDashboard && settings && <button className="secondary" disabled={busy || app.busy} onClick={() => setSkipped(true)}>Continue without applying setup</button>}
        <p role="status">{notice || (settings && waitingForReadback && !configured ? "Radio settings differ from this phone’s group profile." : "")}</p>
      </section>
  );
  // Its own Settings page now, so the form is shown directly.
  const settingsBlock = formSection;

  return (
    <>
      {!showDashboard && formSection}
      {showDashboard && (settingsHost ? createPortal(settingsBlock, settingsHost) : settingsBlock)}
      {showDashboard && children}
    </>
  );
}

export function FollowerReply({ app, nodeId }: { app: ReturnType<typeof useExcursion>; nodeId: number }) {
  const [leader, setLeader] = useState(() => localStorage.getItem(`excursion-reply-to-${nodeId}`) ?? localStorage.getItem(LEADER_KEY) ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const request = app.state.lastRequest;
  const target = /^!?[\da-f]{8}$/i.test(leader) ? Number.parseInt(leader.replace("!", ""), 16) : null;
  const matchedRequest = request && request.sender === target;

  async function reply(help: boolean) {
    if (target == null || busy) return;
    setBusy(true);
    setNotice("Sending…");
    try {
      localStorage.setItem(`excursion-reply-to-${nodeId}`, leader);
      await app.sendReply(target, help);
      setNotice(help ? "Help sent to your radio." : "OK sent to your radio.");
    } catch {
      setNotice("Could not send the reply to your radio. Check the connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>Reply to your leader</h2>
      <div className="setup-form">
        <label>Leader radio ID<input value={leader} placeholder="!1234abcd" onChange={(event) => setLeader(event.target.value.trim())} /></label>
        {request && !matchedRequest && <button className="secondary" onClick={() => setLeader(`!${request.sender.toString(16).padStart(8, "0")}`)}>Select last check-in sender</button>}
      </div>
      {matchedRequest && <p role="status">Check-in received at {new Date(request.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</p>}
      <div className="actions">
        <button disabled={target == null || target === nodeId || busy || app.busy || app.state.connection !== "connected"} onClick={() => void reply(false)}>I’m OK</button>
        <button className="help-button" disabled={target == null || target === nodeId || busy || app.busy || app.state.connection !== "connected"} onClick={() => void reply(true)}>I need help</button>
      </div>
      <p role="status">{busy && <Spinner />}{notice}</p>
    </section>
  );
}
