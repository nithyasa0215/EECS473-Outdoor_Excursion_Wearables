"use client";

import { Capacitor, registerPlugin } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CHECK_IN_TIMEOUT_MS, type FollowerCheckIn } from "@/lib/ble/app-client";
import type { BlePeer } from "@/lib/ble/transport";
import { batteryLabel, isLowBattery, lowBatteryAlert } from "@/lib/battery";
import { bearingDegrees, cardinalLabel, guideCue, haversineMeters, relativeBearing } from "@/lib/geo";
import { FollowerReply, LEADER_KEY, RadioSetupPanel, SETUP_STATUS_EVENT, radioSetupStatus, readGroupProfile } from "./radio-setup";
import { useRadioCompass } from "./use-radio-compass";
import { ThemeSetting } from "./theme-setting";
import { Busy, Spinner } from "./spinner";
import { SetUpRadios } from "./set-up-radios";
import { RadioPage, RadiosList, type GroupRadio } from "./radios-settings";
import { GroupSettingsPage, LeaderPage } from "./group-settings";
import { findRadios, nodeForPeer, peerForNode, rememberRadio } from "@/lib/ble/setup-other";
import { useExcursion } from "./use-excursion";
const alerts = registerPlugin<{
  enable(): Promise<{ granted: boolean }>;
  notify(options: { title: string; body: string }): Promise<void>;
}>("ExcursionAlerts");

const FIX_MAX_AGE = 180_000;
const HELP_CONFIRMATION_MS = 15_000;
const DISCOVERY_MAX_AGE = 15 * 60_000;
const fresh = (at: number | null | undefined, now: number) => at != null && now - at <= FIX_MAX_AGE;
const nodeName = (id: number) => `!${id.toString(16).padStart(8, "0")}`;

function radioDetails(id: number, heardAt: number | null | undefined) {
  const heard = heardAt == null ? "No last-heard time" : `Last heard ${new Date(heardAt).toLocaleString([], {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  })}`;
  return `${nodeName(id)} · ${heard}`;
}

function checkInLabel(checkIn: FollowerCheckIn, now: number) {
  if (["waiting", "received"].includes(checkIn.status) && now - checkIn.sentAt >= CHECK_IN_TIMEOUT_MS) {
    return "No reply";
  }
  return {
    sending: "Sending check-in", waiting: "Waiting for reply", received: "Radio received · waiting for reply",
    ok: "OK", help: "Needs help", noAnswer: "Radio did not answer", failed: "Check-in failed",
  }[checkIn.status];
}

/** "8 s ago", "3 min ago", "2 h ago". */
function ago(at: number, now: number) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/**
 * The one-word status on a follower card. It only restates what the card already showed:
 * the last reply, then the latest check-in (with the same timeout as checkInLabel).
 */
function cardBadge({ checkIn, response, node, now }: {
  checkIn: FollowerCheckIn | undefined;
  response: { status: "ok" | "help"; at: number } | undefined;
  node: boolean;
  now: number;
}): { label: string; tone: "danger" | "okay" | "waiting" | "muted" } {
  if (response?.status === "help") return { label: "Needs help", tone: "danger" };
  if (checkIn) {
    const timedOut = ["waiting", "received"].includes(checkIn.status) && now - checkIn.sentAt >= CHECK_IN_TIMEOUT_MS;
    if (timedOut || checkIn.status === "noAnswer") return { label: "No reply", tone: "waiting" };
    if (checkIn.status === "failed") return { label: "Not sent", tone: "waiting" };
    if (checkIn.status === "ok") return { label: "OK", tone: "okay" };
    if (checkIn.status === "help") return { label: "Needs help", tone: "danger" };
    return { label: "Waiting", tone: "waiting" };
  }
  if (response?.status === "ok") return { label: "OK", tone: "okay" };
  return { label: node ? "Not checked in" : "Not heard", tone: "muted" };
}

function readRadioIds(key: string): number[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? [...new Set(saved.filter(Number.isInteger))] : [];
  } catch {
    return [];
  }
}

function readGroup() {
  if (typeof localStorage === "undefined") return { leader: null, radios: [] };
  const saved = localStorage.getItem(LEADER_KEY);
  const leader = saved && /^![\da-f]{8}$/i.test(saved) ? Number.parseInt(saved.slice(1), 16) : null;
  const radios = readRadioIds("excursion-group-radios");
  return {
    leader,
    radios: leader == null ? radios : [...new Set([leader, ...radios, ...readRadioIds(`excursion-leader-${leader}-followers`)])],
  };
}

export function ExcursionApp() {
  const app = useExcursion();
  const { state } = app;
  const online = state.connection === "connected";
  const [screen, setScreen] = useState<"setup" | "leader" | "follower">("setup");
  const [group, setGroup] = useState(readGroup);
  const [known, setKnown] = useState<Record<number, { name?: string; heardAt?: number | null; verified?: boolean }>>({});
  const [hidden, setHidden] = useState(() => {
    if (typeof localStorage === "undefined") return [];
    const leader = readGroup().leader;
    return localStorage.getItem("excursion-group-hidden") !== null
      ? readRadioIds("excursion-group-hidden")
      : readRadioIds(`excursion-leader-${leader}-hidden`);
  });
  const [showOlder, setShowOlder] = useState(false);
  // The Connect screen is a series of steps, one page each. See STEP_TITLES.
  const [step, setStep] = useState(0);
  const [selectedPeers, setSelectedPeers] = useState<BlePeer[]>([]);
  const [pendingLeader, setPendingLeader] = useState<number | null>(null);
  // Settings is shown over the current screen. The screen underneath stays mounted, hidden,
  // so its alerts, notifications and unsaved inputs keep running while Settings is open.
  const [view, setView] = useState<"main" | "settings">("main");
  const [settingsHost, setSettingsHost] = useState<HTMLDivElement | null>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPage | null>(null);
  const [themeLabel, setThemeLabel] = useState("Follow phone");
  const [selectedRadio, setSelectedRadio] = useState<number | null>(null);
  const mounted = useMounted();
  const [groupRunning, setGroupRunning] = useState(false);
  const [groupPageKey, setGroupPageKey] = useState(0);
  // Each Settings page is a host element that its owner (the dashboard or the radio panel) fills.
  const [distanceHost, setDistanceHost] = useState<HTMLDivElement | null>(null);
  const [compassHost, setCompassHost] = useState<HTMLDivElement | null>(null);
  const [alertsHost, setAlertsHost] = useState<HTMLDivElement | null>(null);
  // Re-read each radio's saved setup state when the setup panel records a new one.
  const [, setSetupSeen] = useState(0);
  useEffect(() => {
    const bump = () => setSetupSeen((value) => value + 1);
    window.addEventListener(SETUP_STATUS_EVENT, bump);
    return () => window.removeEventListener(SETUP_STATUS_EVENT, bump);
  }, []);
  const connectedId = online ? state.nodeId : null;
  const connectedName = state.radioSettings?.name || state.deviceName || undefined;
  const peersByNode = useRef(new Map<number, BlePeer>());

  useEffect(() => {
    if (connectedId != null && app.connectedPeer) {
      peersByNode.current.set(connectedId, app.connectedPeer);
      rememberRadio(connectedId, app.connectedPeer.deviceId);
    }
    if (connectedId == null && state.followers.length === 0) return;
    setKnown((previous) => {
      const next = { ...previous };
      for (const { id, name, heardAt } of state.followers) {
        const old = next[id];
        // The ID is what Bluetooth verifies. A newer name for the same ID comes from that radio
        // (for example after it was renamed), so it replaces the old one.
        next[id] = { ...old, name: name ?? old?.name,
          heardAt: Math.max(heardAt ?? 0, old?.heardAt ?? 0) || null };
      }
      if (connectedId != null) next[connectedId] = { name: connectedName, heardAt: Date.now(), verified: true };
      return next;
    });
  }, [app.connectedPeer, connectedId, connectedName, state.followers]);

  const activeScreen = screen === "leader" && state.nodeId === group.leader ? "leader"
    : screen === "follower" && state.nodeId != null && state.nodeId !== group.leader ? "follower"
    : "setup";

  function addRadio(id: number) {
    setGroup((previous) => ({ ...previous, radios: [...new Set([...previous.radios, id])] }));
  }

  function removeRadio(id: number) {
    setGroup((previous) => ({
      leader: previous.leader === id ? null : previous.leader,
      radios: previous.radios.filter((radio) => radio !== id),
    }));
  }

  function updateHidden(ids: number[]) {
    localStorage.setItem("excursion-group-hidden", JSON.stringify(ids));
    setHidden(ids);
  }

  const openLeader = useCallback((id: number) => {
    localStorage.setItem(LEADER_KEY, nodeName(id));
    localStorage.setItem("excursion-group-radios", JSON.stringify(group.radios));
    localStorage.setItem(`excursion-leader-${id}-followers`, JSON.stringify(group.radios.filter((radio) => radio !== id)));
    setPendingLeader(null);
    setScreen("leader");
  }, [group.radios]);

  async function connectLeader() {
    const id = group.leader;
    if (id == null) return;
    if (connectedId === id) {
      openLeader(id);
      return;
    }
    const peer = peersByNode.current.get(id);
    if (peer) {
      setPendingLeader(id);
      await app.connectPeer(peer);
    }
  }

  useEffect(() => {
    if (pendingLeader == null || app.busy) return;
    if (pendingLeader === connectedId && pendingLeader === group.leader) openLeader(pendingLeader);
    else if (connectedId != null || state.error) setPendingLeader(null);
  }, [app.busy, connectedId, group.leader, openLeader, pendingLeader, state.error]);

  // Names of radios whose ID is certain: confirmed over Bluetooth, or already in the group. Another
  // entry with the same name but a different, unverified ID is an old copy of that radio: radios
  // remember every ID they have heard, and a radio can get a new ID when it is set up or reflashed.
  // Those copies can never be added, so they are left out of the list.
  const certainNames = new Set(Object.entries(known)
    .filter(([id, radio]) => radio.name && (radio.verified || group.radios.includes(Number(id))))
    .map(([, radio]) => radio.name));
  const candidates = Object.entries(known).map(([id, radio]) => ({ id: Number(id), ...radio }))
    .filter(({ id }) => !group.radios.includes(id) && !hidden.includes(id))
    .filter(({ name, verified }) => verified || !name || !certainNames.has(name));
  const recent = candidates.filter(({ id, heardAt }) => id === connectedId || (heardAt != null && Date.now() - heardAt <= DISCOVERY_MAX_AGE));
  const older = candidates.filter((radio) => !recent.includes(radio));
  const names = new Set<string>();
  const duplicateNames = new Set<string | undefined>();
  for (const { name } of candidates) {
    if (!name) continue;
    if (names.has(name)) duplicateNames.add(name);
    names.add(name);
  }
  const followers = group.radios.filter((id) => id !== group.leader);
  const leaderReady = group.leader != null && radioSetupStatus(group.leader) === "ok";
  const nearby = app.peers.filter((peer) => peer.deviceId !== app.connectedPeer?.deviceId);
  const stepDone = [
    connectedId != null,
    leaderReady,
    selectedPeers.length > 0 || followers.length > 0,
    followers.length > 0 && followers.every((id) => radioSetupStatus(id) === "ok"),
    false,
  ];

  // A group set up before starts at the last step; Back reaches the others. Read after loading,
  // since the saved group is only on this phone.
  useEffect(() => {
    const saved = readGroup();
    if (saved.leader != null && radioSetupStatus(saved.leader) === "ok") setStep(STEP_TITLES.length - 1);
  }, []);

  function goNext() {
    // Step 1 makes the connected radio the leader.
    if (step === 0 && connectedId != null && group.leader !== connectedId) {
      setGroup((previous) => ({ leader: connectedId, radios: [...new Set([connectedId, ...previous.radios])] }));
    }
    setStep(Math.min(step + 1, STEP_TITLES.length - 1));
  }

  const showingSettings = view === "settings";
  const groupRadios: GroupRadio[] = [...group.radios].sort((a, b) => Number(b === group.leader) - Number(a === group.leader))
    .map((id) => {
      const follower = state.followers.find((item) => item.id === id);
      return {
        id,
        name: (id === connectedId ? connectedName : undefined) ?? known[id]?.name ?? follower?.name,
        leader: id === group.leader,
        heardAt: follower?.heardAt ?? known[id]?.heardAt,
        battery: state.batteries[id],
      };
    });
  const selected = groupRadios.find((radio) => radio.id === selectedRadio);
  const savedProfile = mounted && showingSettings ? readGroupProfile() : null;
  const groupProfileLabel = savedProfile ? savedProfile.channel : "Not set up";

  function openSettingsPage(page: SettingsPage) {
    // Group radio settings starts fresh each time, unless it is still updating radios.
    if (page === "groupSettings" && !groupRunning) setGroupPageKey((key) => key + 1);
    setSettingsPage(page);
  }

  /** Make another radio in the group the leader, connect to it, and open its dashboard. */
  async function chooseLeader(id: number) {
    setGroup((previous) => ({ ...previous, leader: id, radios: [...new Set([id, ...previous.radios])] }));
    setView("main");
    setSettingsPage(null);
    setScreen("setup");
    setStep(STEP_TITLES.length - 1);
    if (connectedId === id) {
      openLeader(id);
      return;
    }
    let peer = peersByNode.current.get(id) ?? peerForNode(app.peers, id);
    if (!peer && Capacitor.isNativePlatform()) {
      const skip = app.connectedPeer ? [app.connectedPeer.deviceId] : [];
      peer = (await findRadios(await app.lookForDevices(), [id], skip, () => undefined)).get(id);
    }
    if (!peer) return; // Step 5 then says to connect the new leader.
    setPendingLeader(id);
    await app.connectPeer(peer);
  }
  const radioSetUp = connectedId != null && radioSetupStatus(connectedId) === "ok";
  // Read again each time Settings renders, so a newly saved limit shows on its row.
  const savedDistance = showingSettings && connectedId != null && typeof localStorage !== "undefined"
    ? localStorage.getItem(`excursion-leader-${connectedId}-distance`) : null;
  const leaderAvailable = group.leader != null && (group.leader === connectedId || peersByNode.current.has(group.leader));
  const appError = app.scanError || state.error;

  return (
    <main className="console">
      <header className="topbar">
        <div>
          <p className="kicker">EXCURSION</p>
          <h1>{showingSettings ? (settingsPage === "member" ? selected?.name ?? (selectedRadio != null ? nodeName(selectedRadio) : "Radio")
            : settingsPage ? SETTINGS_PAGES[settingsPage].title : "Settings")
            : activeScreen === "leader" ? "Leader" : activeScreen === "follower" ? "Follower" : "Connect"}</h1>
        </div>
        <button className="icon-button" data-tip={showingSettings ? "Close settings" : "Settings"}
          aria-label={showingSettings ? "Close settings" : "Settings"} aria-pressed={showingSettings}
          onClick={() => { setView(showingSettings ? "main" : "settings"); setSettingsPage(null); }}>
          {showingSettings ? <CloseIcon /> : <GearIcon />}
        </button>
        <div className="topbar-status">
          <span className="connection">{state.connection === "scanning" || state.connection === "reconnecting"
            ? <Spinner /> : <i data-online={online} />}
            {online ? "Connected" : state.connection === "reconnecting" ? "Reconnecting" : state.connection === "scanning" ? "Connecting" : "Offline"}
            {online && connectedName ? ` · ${connectedName}` : ""}
          </span>
          {online && connectedId != null && state.batteries[connectedId] && (
            <span className={`topbar-battery${isLowBattery(state.batteries[connectedId]) ? " low" : ""}`}
              title="Battery of the connected radio">{batteryLabel(state.batteries[connectedId])}</span>
          )}
        </div>
      </header>
      {appError && <p className="warning" role="alert">{appError}</p>}
      <div hidden={showingSettings}>
      {activeScreen === "setup" && (
        <p className="step-title"><span className="kicker">STEP {step + 1} OF {STEP_TITLES.length}</span>
          <strong>{STEP_TITLES[step]}</strong></p>
      )}
      {activeScreen === "setup" && step === 0 && (
        <section className="panel">
          <p>Turn on the radio the leader will carry and keep it near the phone. Connect to it here.</p>
          {state.connection === "scanning" && (
            <p className="working" role="status"><Spinner />Connecting… Confirm the Bluetooth PIN if prompted.</p>
          )}
          {connectedId != null && (
            <div className="follower">
              <div><strong>{connectedName ?? nodeName(connectedId)}</strong>
                <small className="peer-details">{nodeName(connectedId)} · Connected</small></div>
              {state.mode !== "idle" && <button className="secondary" disabled={app.busy}
                onClick={() => { setScreen("setup"); void app.leave(); }}>Disconnect</button>}
            </div>
          )}
          {connectedId != null && group.leader != null && connectedId !== group.leader && (
            <p>The saved leader is {known[group.leader]?.name ?? nodeName(group.leader)}. Next makes this radio the leader instead.</p>
          )}
          {state.mode === "idle" && <div className="actions">
            <button disabled={app.busy || app.scanning} onClick={() => void (Capacitor.isNativePlatform() ? app.lookForDevices() : app.connectBeacon())}>
              <Busy active={app.scanning}>{app.scanning ? "Scanning…" : "Find radios"}</Busy>
            </button>
            {app.rememberedName && <button className="secondary" disabled={app.busy || app.scanning}
              onClick={() => void app.connectBeacon(true)}>Reconnect {app.rememberedName}</button>}
          </div>}
          {state.mode === "idle" && app.peers.map((peer) => (
            <button key={peer.deviceId} className="secondary peer" disabled={app.busy}
              onClick={() => void app.connectPeer(peer)}>{peer.name} <span>Connect</span></button>
          ))}
          {connectedId != null && (
            <p className="step-aside">Is this radio a follower&apos;s?{" "}
              <button className="link" disabled={app.busy} onClick={() => setScreen("follower")}>Open the follower screen</button></p>
          )}
        </section>
      )}
      {activeScreen === "setup" && step === 1 && (group.leader == null || connectedId !== group.leader) && (
        <section className="panel">
          {group.leader != null && leaderReady
            ? <p className="okay">✓ {known[group.leader]?.name ?? nodeName(group.leader)} is set up. Tap Next.</p>
            : <p className={state.connection === "reconnecting" ? "working" : undefined}>{state.connection === "reconnecting" ? <><Spinner />The leader is restarting. Reconnecting…</>
              : "Connect to the leader to set it up. After setup it restarts; reconnect to check it."}</p>}
          {state.mode === "idle" && !leaderReady && <div className="actions">
            {app.rememberedName && <button disabled={app.busy || app.scanning} onClick={() => void app.connectBeacon(true)}>Reconnect {app.rememberedName}</button>}
            <button className="secondary" onClick={() => setStep(0)}>Back to Connect</button>
          </div>}
        </section>
      )}
      {activeScreen === "setup" && step === 1 && group.leader != null && connectedId === group.leader && leaderReady && (
        <section className="panel">
          <p className="okay">✓ {connectedName ?? nodeName(group.leader)} is set up with the group settings. Tap Next.</p>
          <p>Its radio settings are in Settings.</p>
        </section>
      )}
      {activeScreen === "setup" && step === 2 && (
        <section className="panel">
          <p>Turn on each follower radio and keep it near the phone. Select the radios in your group; you set them up and name them next.</p>
          {Capacitor.isNativePlatform() ? <>
            <button className="secondary" disabled={app.busy || app.scanning} onClick={() => void app.lookForDevices()}>
              <Busy active={app.scanning}>{app.scanning ? "Looking…" : "Find radios"}</Busy>
            </button>
            {nearby.length === 0 && !app.scanning && <p>No other radios found yet. Turn them on and tap Find radios.</p>}
            {nearby.map((peer) => (
              <label key={peer.deviceId} className="follower choice-row">
                <span><input type="checkbox" className="leader-choice" checked={selectedPeers.some((item) => item.deviceId === peer.deviceId)}
                  onChange={(event) => setSelectedPeers((current) => event.target.checked
                    ? [...current, peer] : current.filter((item) => item.deviceId !== peer.deviceId))} />{" "}
                  <strong>{peer.name}</strong></span>
              </label>
            ))}
          </> : <p>Setting up followers needs the Excursion app on a phone or Mac.</p>}
          {followers.length > 0 && <>
            <h3 className="step-subhead">In the group</h3>
            {followers.map((id) => (
              <div className="follower" key={id}>
                <div><strong>{known[id]?.name ?? nodeName(id)}</strong>
                  <small className="peer-details">{nodeName(id)}</small><SetupBadge nodeId={id} /></div>
                <button className="secondary" disabled={app.busy} onClick={() => removeRadio(id)} aria-label={`Remove ${nodeName(id)}`}>Remove</button>
              </div>
            ))}
          </>}
          {(recent.length > 0 || older.length > 0) && <details>
            <summary>Radios already set up, heard over the group channel ({recent.length + older.length})</summary>
            {candidates.some(({ name }) => duplicateNames.has(name)) && (
              <p>Some radios share a name. Connect the physical radio to use its exact ID.</p>
            )}
            {(showOlder ? [...recent, ...older] : recent).map(({ id, name, heardAt, verified }) => (
              <div className="follower" key={id}>
                <div><strong>{name ?? nodeName(id)}</strong><small className="peer-details">
                  {radioDetails(id, heardAt)}{verified ? " · Verified over Bluetooth" : duplicateNames.has(name) ? " · Same name, ID unverified" : ""}
                </small></div>
                <div className="actions">
                  <button className="secondary" disabled={app.busy || (!verified && duplicateNames.has(name))} onClick={() => addRadio(id)}>Add</button>
                  <button className="secondary" onClick={() => updateHidden([...hidden, id])} aria-label={`Hide ${nodeName(id)}`}>Hide</button>
                </div>
              </div>
            ))}
            {older.length > 0 && <button className="secondary" onClick={() => setShowOlder(!showOlder)}>
              {showOlder ? "Hide older radios" : `Show older radios (${older.length})`}
            </button>}
            {hidden.length > 0 && <button className="secondary" onClick={() => updateHidden([])}>Show hidden radios again</button>}
          </details>}
        </section>
      )}
      {activeScreen === "setup" && step === 3 && (
        Capacitor.isNativePlatform() ? (
          <SetUpRadios peers={selectedPeers} scanning={false} connectedPeerId={app.connectedPeer?.deviceId ?? null}
            onScan={() => setStep(2)} onAdded={(id, name) => {
              addRadio(id);
              setKnown((previous) => ({ ...previous, [id]: { ...previous[id], name } }));
            }} title="Name and set up" showFind={false}
            currentName={(peer) => {
              const id = nodeForPeer(peer, Object.keys(known).map(Number));
              return id != null ? known[id]?.name : undefined;
            }}
            intro="Give each follower a name and set it up. The leader stays connected. Keep each radio near the phone."
            empty={followers.length > 0 ? "No new radios selected. The followers already in the group are below." : "No radios selected. Go Back to choose followers."} />
        ) : <section className="panel"><p>Setting up followers needs the Excursion app on a phone or Mac.</p></section>
      )}
      {activeScreen === "setup" && step === 3 && followers.length > 0 && (
        <section className="panel">
          <h2>Followers in the group</h2>
          {followers.map((id) => (
            <div className="follower" key={id}>
              <div><strong>{known[id]?.name ?? nodeName(id)}</strong>
                <small className="peer-details">{nodeName(id)}</small><SetupBadge nodeId={id} /></div>
            </div>
          ))}
        </section>
      )}
      {activeScreen === "setup" && step === 4 && (
        <section className="panel">
          {group.leader == null ? <p>No leader chosen yet. Go back to step 1.</p> : <>
            <div className="follower">
              <div><strong>{known[group.leader]?.name ?? nodeName(group.leader)}</strong>
                <small className="peer-details">Leader · {nodeName(group.leader)}{connectedId === group.leader ? " · Connected" : ""}</small>
                <SetupBadge nodeId={group.leader} /></div>
            </div>
            {followers.map((id) => (
              <div className="follower" key={id}>
                <div><strong>{known[id]?.name ?? nodeName(id)}</strong>
                  <small className="peer-details">Follower · {nodeName(id)}</small><SetupBadge nodeId={id} /></div>
                <button className="secondary" disabled={app.busy} onClick={() => removeRadio(id)} aria-label={`Remove ${nodeName(id)}`}>Remove</button>
              </div>
            ))}
            {followers.length === 0 && <p>No followers yet. Go back to add them.</p>}
            <div className="actions step-main-action">
              <button disabled={!leaderAvailable || app.busy} onClick={() => void connectLeader()}>
                <Busy active={pendingLeader != null}>{pendingLeader != null ? "Connecting to the leader…"
                  : group.leader === connectedId && connectedId != null ? "Open leader dashboard" : "Connect leader and open dashboard"}</Busy>
              </button>
            </div>
            {!leaderAvailable && <p>Connect the leader to open its dashboard: go back to step 1 and connect it.</p>}
          </>}
        </section>
      )}
      {state.nodeId != null && (
        <div hidden={activeScreen === "setup" && (step !== 1 || connectedId !== group.leader || leaderReady)}>
        <RadioSetupPanel key={state.nodeId} app={app} nodeId={state.nodeId} settingsHost={settingsHost}
          choosesGroup={group.leader == null || state.nodeId === group.leader}>
          {activeScreen === "leader" && <Group key={state.nodeId} app={app} nodeId={state.nodeId}
            roster={group.radios.filter((id) => id !== group.leader)}
            settingsHosts={{ distance: distanceHost, compass: compassHost, alerts: alertsHost }} />}
          {activeScreen === "follower" && <FollowerReply app={app} nodeId={state.nodeId} />}
        </RadioSetupPanel>
        </div>
      )}
      {activeScreen === "setup" && (
        <>
        {/* Keeps the last panel clear of the bar fixed to the bottom of the screen. */}
        <div className="step-spacer" />
        <nav className="step-footer" aria-label="Setup steps"><div className="step-footer-inner">
          <div className="step-buttons">
            {step > 0 ? <button className="secondary" onClick={() => setStep(step - 1)}>Back</button> : <span />}
            {step < STEP_TITLES.length - 1 && (
              <button className={stepDone[step] ? "" : "secondary"} disabled={app.busy || (step === 0 && connectedId == null)}
                onClick={goNext}>{stepDone[step] || step === 0 ? "Next" : "Skip"}</button>
            )}
          </div>
          <div className="step-progress" role="progressbar" aria-label="Setup progress"
            aria-valuemin={1} aria-valuemax={STEP_TITLES.length} aria-valuenow={step + 1}>
            <i style={{ width: `${((step + 1) / STEP_TITLES.length) * 100}%` }} />
          </div>
        </div></nav>
        </>
      )}
      </div>
      <div hidden={!showingSettings}>
        {settingsPage == null ? (
          <SettingsHome open={openSettingsPage} rows={[
            // The saved group is only known after the page loads, so this row waits for that.
            { title: "Group", rows: mounted && group.radios.length > 0 ? [
              { page: "radios" as const, value: String(group.radios.length) },
              { page: "groupSettings" as const, value: groupProfileLabel },
              { page: "leader" as const, value: group.leader == null ? "None"
                : groupRadios.find((radio) => radio.leader)?.name ?? nodeName(group.leader) },
            ] : [] },
            { title: "Radio", rows: [
              { page: "connection", value: online ? connectedName ?? "Connected" : state.connection === "reconnecting" ? "Reconnecting" : "Offline" },
              ...(radioSetUp ? [{ page: "radio" as const }] : []),
            ] },
            ...(activeScreen === "leader" ? [{ title: "Alerts", rows: [
              { page: "distance" as const, value: savedDistance ? `${savedDistance} m` : "Off" },
              { page: "alerts" as const },
            ] }] : []),
            { title: "Display", rows: [
              { page: "theme", value: themeLabel },
              ...(activeScreen === "leader" ? [{ page: "compass" as const }] : []),
            ] },
          ]} />
        ) : (
          <button className="back-link" onClick={() => setSettingsPage(settingsPage === "member" ? "radios" : null)}>
            <span aria-hidden="true">‹</span> {settingsPage === "member" ? "Radios" : "Settings"}</button>
        )}
        {/* Mounted while it updates radios, so leaving the page does not stop it. */}
        {mounted && (groupRunning || settingsPage === "groupSettings") && (
          <div hidden={settingsPage !== "groupSettings"}>
            <GroupSettingsPage key={groupPageKey} app={app} radios={groupRadios} leaderId={group.leader}
              connectedId={connectedId} knownPeers={peersByNode.current} onRunning={setGroupRunning} />
          </div>
        )}
        {settingsPage === "leader" && (
          <LeaderPage radios={groupRadios} leaderId={group.leader} busy={app.busy || pendingLeader != null} onChoose={(id) => void chooseLeader(id)} />
        )}
        {settingsPage === "radios" && (
          <RadiosList radios={groupRadios} connectedId={connectedId}
            open={(id) => { setSelectedRadio(id); setSettingsPage("member"); }} />
        )}
        {settingsPage === "member" && selected && (
          <RadioPage key={selected.id} radio={selected} app={app} connectedId={connectedId} knownPeers={peersByNode.current}
            onRenamed={(id, name) => setKnown((previous) => ({ ...previous, [id]: { ...previous[id], name } }))}
            onRemove={(id) => { removeRadio(id); setSettingsPage("radios"); }} />
        )}
        <div hidden={settingsPage !== "connection"}>
          <section className="panel">
            <p><strong>{connectedName ?? "No radio connected"}</strong></p>
            {connectedId != null && <small className="peer-details">Radio ID {nodeName(connectedId)}</small>}
            <div className="actions">
              {activeScreen !== "setup" && <button className="secondary" disabled={app.busy}
                onClick={() => { setView("main"); setSettingsPage(null); setScreen("setup"); }}>Edit group or change leader</button>}
              {state.mode !== "idle" && <button className="secondary" disabled={app.busy}
                onClick={() => { setView("main"); setSettingsPage(null); setScreen("setup"); void app.leave(); }}>Disconnect</button>}
            </div>
          </section>
        </div>
        <div hidden={settingsPage !== "theme"}><ThemeSetting onChange={setThemeLabel} /></div>
        {/* Filled by the leader dashboard (Group), which keeps running while Settings is open. */}
        <div hidden={settingsPage !== "distance"} ref={setDistanceHost} />
        <div hidden={settingsPage !== "compass"} ref={setCompassHost} />
        <div hidden={settingsPage !== "alerts"} ref={setAlertsHost} />
        {/* Filled by RadioSetupPanel once the connected radio is set up. */}
        <div hidden={settingsPage !== "radio"} ref={setSettingsHost} />
      </div>
    </main>
  );
}

type SettingsPage = "radios" | "member" | "groupSettings" | "leader" | "connection" | "radio" | "distance" | "alerts" | "theme" | "compass";

/** Each Settings page: its title, and the icon and colour of its row, as in iPhone Settings. */
const SETTINGS_PAGES: Record<SettingsPage, { title: string; icon: string; tint: string }> = {
  radios: { title: "Radios", icon: "👥", tint: "#16a34a" },
  groupSettings: { title: "Group radio settings", icon: "📶", tint: "#0ea5e9" },
  leader: { title: "Leader", icon: "★", tint: "#eab308" },
  // One radio's page; its title is that radio's name.
  member: { title: "Radio", icon: "📻", tint: "#16a34a" },
  connection: { title: "Connection", icon: "📡", tint: "#3b82f6" },
  radio: { title: "Radio settings", icon: "📻", tint: "#64748b" },
  distance: { title: "Distance alert", icon: "📏", tint: "#f97316" },
  alerts: { title: "Phone alerts", icon: "🔔", tint: "#ef4444" },
  theme: { title: "Theme", icon: "🎨", tint: "#a855f7" },
  compass: { title: "Compass", icon: "🧭", tint: "#14b8a6" },
};

/** The Settings home: grouped rows, each opening its own page. */
function SettingsHome({ rows, open }: {
  rows: Array<{ title: string; rows: Array<{ page: SettingsPage; value?: string }> }>;
  open: (page: SettingsPage) => void;
}) {
  return <>{rows.filter((group) => group.rows.length > 0).map((group) => (
    <section key={group.title} className="settings-group">
      <h2 className="settings-group-title">{group.title}</h2>
      <ul className="settings-list">
        {group.rows.map(({ page, value }) => (
          <li key={page}>
            <button className="settings-row" onClick={() => open(page)}>
              <span className="row-icon" style={{ background: SETTINGS_PAGES[page].tint }} aria-hidden="true">{SETTINGS_PAGES[page].icon}</span>
              <span className="row-label">{SETTINGS_PAGES[page].title}</span>
              {value && <span className="row-value">{value}</span>}
              <span className="chevron" aria-hidden="true">›</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  ))}</>;
}

function GearIcon() {
  return <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>;
}

function CloseIcon() {
  return <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>;
}

const SETUP_BADGES = {
  ok: { label: "✓ Set up", tone: "okay" },
  stale: { label: "Needs setup again", tone: "waiting" },
  needs: { label: "Needs setup", tone: "waiting" },
  unknown: { label: "Not checked yet", tone: "muted" },
} as const;

/**
 * False on the first render. The page is pre-built without this phone's saved data, so anything
 * read from localStorage is drawn only after the page has loaded, or React reports a mismatch.
 */
function useMounted() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

/** Whether this phone last saw the radio set up with the group's current settings. */
function SetupBadge({ nodeId }: { nodeId: number }) {
  const mounted = useMounted();
  if (!mounted) return null;
  const badge = SETUP_BADGES[radioSetupStatus(nodeId) ?? "unknown"];
  return <span className={`badge ${badge.tone} setup-badge`}>{badge.label}</span>;
}

/** The order to get a group ready, ticked off from what this phone has seen. */
const STEP_TITLES = ["Connect the leader", "Set up the leader", "Choose followers", "Set up followers", "Open the dashboard"];

function Group({ app, nodeId, roster, settingsHosts }: {
  app: ReturnType<typeof useExcursion>;
  nodeId: number;
  roster: number[];
  /** The Settings pages this dashboard's distance, compass and phone alert settings are shown on. */
  settingsHosts?: { distance?: HTMLElement | null; compass?: HTMLElement | null; alerts?: HTMLElement | null };
}) {
  const { state } = app;
  const storage = `excursion-leader-${nodeId}`;
  const [limit, setLimit] = useState(() => localStorage.getItem(`${storage}-distance`) ?? "");
  const [draft, setDraft] = useState(limit);
  const [now, setNow] = useState(Date.now);
  const [notificationStatus, setNotificationStatus] = useState("");
  const [positionRequests, setPositionRequests] = useState<Record<number, string>>({});
  const compass = useRadioCompass();
  const [urgent, setUrgent] = useState<Record<string, string>>({});
  const [dismissedHelp, setDismissedHelp] = useState<Record<number, number>>({});
  const notifiedHelp = useRef(new Map<number, number>());
  // Radios already alerted for low battery, so each drop below 20% alerts once.
  const lowBatteryAlerted = useRef(new Set<number>());
  const outside = useRef(new Set<number>());
  const online = state.connection === "connected";
  const nameCounts = new Map<string, number>();
  for (const { name } of state.followers) {
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  function radioLabel(id: number, name: string | null | undefined) {
    if (!name) return nodeName(id);
    return (nameCounts.get(name) ?? 0) > 1 ? `${name} (${nodeName(id)})` : name;
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const leaderFresh = online && state.gpsFix && fresh(state.gpsAt, now);
  const rows = roster.map((id) => {
    const node = state.followers.find((follower) => follower.id === id);
    const distance = leaderFresh && node?.fix && fresh(node.positionAt, now) &&
        state.gpsLat != null && state.gpsLon != null && node.lat != null && node.lon != null
      ? haversineMeters(state.gpsLat, state.gpsLon, node.lat, node.lon) : null;
    const bearing = distance != null && distance >= 5 &&
        state.gpsLat != null && state.gpsLon != null && node?.lat != null && node.lon != null
      ? bearingDegrees(state.gpsLat, state.gpsLon, node.lat, node.lon) : null;
    return { id, node, distance, bearing, name: radioLabel(id, node?.name) };
  });

  const availableIds = rows.filter(({ node }) => node).map(({ id }) => id);

  useEffect(() => {
    if (!online) return;
    const incoming: Record<string, string> = {};
    const notify: string[] = [];
    const backInBounds: string[] = [];
    for (const { id, distance, name } of rows) {
      const helpCount = state.helpCount[id] ?? 0;
      if (helpCount > (notifiedHelp.current.get(id) ?? 0)) {
        notifiedHelp.current.set(id, helpCount);
        if (state.responses[id]?.status === "help") {
          notify.push(`${name} needs help.`);
        }
      }
      if (!limit || (distance != null && distance <= Number(limit))) {
        outside.current.delete(id);
        // Back within the limit (or alerts turned off): its out-of-bounds notice no longer applies.
        // An unknown distance keeps the notice, since the follower is not confirmed back.
        backInBounds.push(`distance-${id}`);
      } else if (distance != null && !outside.current.has(id)) {
        outside.current.add(id);
        incoming[`distance-${id}`] = `${name} is out of bounds (${Math.round(distance)} m away).`;
      }
    }
    for (const { id, name } of [{ id: nodeId, name: "Your radio (leader)" }, ...rows]) {
      const reading = state.batteries[id];
      const { alert, alerted } = lowBatteryAlert(reading, lowBatteryAlerted.current.has(id));
      if (alerted) lowBatteryAlerted.current.add(id);
      else lowBatteryAlerted.current.delete(id);
      if (alert && reading?.percent != null) notify.push(`${name}: battery low (${Math.round(reading.percent)}%).`);
    }
    if (Object.keys(incoming).length > 0) setUrgent((previous) => ({ ...previous, ...incoming }));
    if (backInBounds.length > 0) {
      setUrgent((previous) => {
        if (!backInBounds.some((key) => key in previous)) return previous;
        const next = { ...previous };
        for (const key of backInBounds) delete next[key];
        return next;
      });
    }
    if (Capacitor.isNativePlatform()) {
      for (const body of [...notify, ...Object.values(incoming)]) {
        void alerts.notify({ title: "Excursion alert", body }).catch((error: Error) => setNotificationStatus(error.message));
      }
    }
  }, [limit, nodeId, online, rows, state.batteries, state.helpCount, state.responses]);

  async function requestFix(id: number) {
    let status = "GPS request sent. Waiting for a position report.";
    try {
      await app.requestPosition(id);
    } catch (error) {
      status = error instanceof Error ? error.message : "Could not request a position.";
    }
    setPositionRequests((previous) => ({ ...previous, [id]: status }));
  }

  async function enableAlerts() {
    try {
      const { granted } = await alerts.enable();
      setNotificationStatus(granted ? "Phone alerts enabled." : "Allow notifications in system settings.");
    } catch {
      setNotificationStatus("Could not enable phone alerts.");
    }
  }

  // Shown on the Settings screen. Rendered from here so the distance limit, compass and alert
  // logic above keep running while the dashboard is in view.
  const distanceSection = (
    <section className="panel">
      <form className="actions distance-form" onSubmit={(event) => {
        event.preventDefault();
        localStorage.setItem(`${storage}-distance`, draft);
        setLimit(draft);
      }}>
        <label htmlFor="distance">Maximum distance (m)</label>
        <input type="number" id="distance" min="1" max="100000" step="1" placeholder="Off" value={draft}
          onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" className="secondary">Save</button>
      </form>
      <p>{limit ? `Alert beyond ${limit} m. Positions expire after 3 minutes.` : "Distance alerts are off. Enter a distance to turn them on."}</p>
    </section>
  );
  const compassSection = (
    <section className="panel">
      {compass.supported ? <>
        <button className="secondary" onClick={compass.toggle} disabled={!online}>
          {compass.enabled ? "Turn off compass" : "Enable iPhone compass"}
        </button>
        <p>With the compass on, each follower card shows an arrow toward that follower.</p>
        {compass.status && <p role="status">{compass.status}</p>}
      </> : <p>The compass needs the Excursion app on a phone.</p>}
    </section>
  );
  const alertsSection = (
    <section className="panel">
      <p>Keep Excursion open and connected to receive Help, distance and low battery alerts.</p>
      {Capacitor.isNativePlatform() &&
        <button className="secondary" onClick={() => void enableAlerts()}>Enable phone alerts</button>}
      {notificationStatus && <p role="status">{notificationStatus}</p>}
    </section>
  );
  const place = (section: React.ReactNode, host: HTMLElement | null | undefined) => host ? createPortal(section, host) : null;

  const tally = new Map<string, number>();
  for (const { id, node, distance } of rows) {
    const label = cardBadge({ checkIn: state.checkIns[id], response: state.responses[id], node: Boolean(node), now }).label;
    tally.set(label, (tally.get(label) ?? 0) + 1);
    if (distance != null && Boolean(limit) && distance > Number(limit)) tally.set("out of bounds", (tally.get("out of bounds") ?? 0) + 1);
  }
  const summaryLine = rows.length === 0 ? "No followers selected"
    : ["OK", "Needs help", "Waiting", "No reply", "Not sent", "out of bounds", "Not checked in", "Not heard"]
      .filter((label) => tally.get(label))
      .map((label) => `${tally.get(label)} ${label === "OK" ? label : label.toLowerCase()}`)
      .join(" · ");

  return (
    <>
      {rows.map(({ id, name }) => {
        const response = state.responses[id];
        const count = state.helpCount[id];
        if (response?.status === "help" && dismissedHelp[id] !== count) {
          return <div key={id} className="warning urgent" role="alert">
            <strong>{name} needs help.</strong>
            <button className="secondary" onClick={() => setDismissedHelp((previous) => ({ ...previous, [id]: count }))}>
              Dismiss
            </button>
          </div>;
        }
        if (response?.helpResolvedAt != null && now - response.helpResolvedAt < HELP_CONFIRMATION_MS) {
          return <div key={id} className="panel" role="status"><strong>{name} says they’re OK.</strong></div>;
        }
        return null;
      })}
      {Object.entries(urgent).map(([key, message]) => (
        <div key={key} className="warning urgent" role="alert"><strong>{message}</strong>
          <button className="secondary" onClick={() => setUrgent((previous) => {
            const next = { ...previous };
            delete next[key];
            return next;
          })}>Dismiss</button>
        </div>
      ))}
      <section className="panel">
        <div className="group-summary">
          <div>
            <h2>Followers <span>· {roster.length} selected</span></h2>
            <p className="summary-line">{summaryLine}</p>
          </div>
          <div className="actions">
            <button disabled={!online || app.busy || availableIds.length === 0}
              onClick={() => void app.checkIn(availableIds)}><Busy active={app.sendingCheckIns}>
                {app.sendingCheckIns ? "Sending check-ins…" : "Check in with group"}</Busy></button>
            {app.sendingCheckIns && <button className="secondary" onClick={app.cancelQueuedCheckIns}>Cancel unsent check-ins</button>}
          </div>
        </div>
        {app.sendingCheckIns && <p role="status">Sending one check-in at a time so the radio can accept each message.</p>}
        {rows.length === 0 && <p>Add followers from Connect group to start tracking them.</p>}
        {rows.map(({ id, node, name, distance, bearing }) => {
          const response = state.responses[id];
          const checkIn = state.checkIns[id];
          const arrow = bearing == null || compass.heading == null ? null : relativeBearing(bearing, compass.heading);
          const currentFix = node?.fix && fresh(node.positionAt, now);
          const beyond = distance != null && Boolean(limit) && distance > Number(limit);
          const needsHelp = response?.status === "help";
          const badge = cardBadge({ checkIn, response, node: Boolean(node), now });
          const battery = state.batteries[id];
          const lowBattery = isLowBattery(battery);
          return (
            <article key={id} className={`follower-card${needsHelp || beyond ? " alarm" : ""}`}>
              {(needsHelp || beyond) && (
                <p className="alarm-label" role="alert">
                  {[needsHelp && "NEEDS HELP", beyond && "OUT OF BOUNDS"].filter(Boolean).join(" · ")}
                </p>
              )}
              <div className="card-head">
                <h3>{name}</h3>
                <span className="card-badges">
                  {lowBattery && <span className="badge waiting">Low battery</span>}
                  <span className={`badge ${badge.tone}${badge.label === "Waiting" ? " pending" : ""}`}>{badge.label}</span>
                </span>
              </div>
              <div className="card-main">
                {arrow != null && <span className="compass-arrow" aria-hidden="true" style={{ transform: `rotate(${arrow}deg)` }}>↑</span>}
                <div>
                  <p className="card-distance">
                    {distance != null
                      ? `${Math.round(distance)} m${bearing != null ? ` · ${cardinalLabel(bearing)}` : ""}`
                      : !node?.fix ? "No GPS fix" : !currentFix ? "Position too old" : "Distance unavailable"}
                  </p>
                  <p className="card-heard">{node?.heardAt != null ? `Heard ${ago(node.heardAt, now)}` : "Not heard yet"}
                    {battery && <> · <span className={`nowrap${lowBattery ? " battery-low" : ""}`}>{batteryLabel(battery)}</span></>}</p>
                </div>
                <button className="card-check-in" disabled={!online || app.busy || !node}
                  onClick={() => void app.checkIn([id])}><Busy active={checkIn?.status === "sending"}>
                  {checkIn?.status === "sending" ? "Sending…" : "Check in"}</Busy></button>
              </div>
              <details className="card-details">
                <summary>Details</summary>
                {/* Battery, last heard and radio ID are on this radio's page in Settings → Radios. */}
                <h4 className="detail-heading">Location</h4>
                <dl className="detail-list">
                  <dt>Distance</dt>
                  <dd>{distance == null ? "Unavailable" : `${Math.round(distance)} m`}
                    {bearing != null && ` · ${cardinalLabel(bearing)} (${Math.round(bearing) % 360}° true)`}
                    {beyond && <span className="danger"> · Out of bounds</span>}</dd>
                  {(arrow != null || (distance != null && bearing == null)) && <>
                    <dt>Direction</dt>
                    <dd>{arrow != null ? guideCue(arrow) : "Too close for a reliable direction"}</dd>
                  </>}
                  <dt>GPS</dt>
                  <dd className="gps-coordinates">{node?.fix && node.lat != null && node.lon != null
                    ? <>{currentFix ? "Live fix" : "Last known fix"}
                      {node.positionAt != null && ` at ${new Date(node.positionAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}
                      <br />{node.lat.toFixed(5)}, {node.lon.toFixed(5)}</>
                    : "Waiting for a GPS fix"}</dd>
                </dl>
                {positionRequests[id] && !currentFix && <p role="status" className="working">
                  {positionRequests[id].startsWith("GPS request sent") && <Spinner />}{positionRequests[id]}</p>}
                <div className="actions">
                  <button className="secondary" disabled={!online || app.busy || !node}
                    onClick={() => void requestFix(id)}>Request GPS fix</button>
                </div>
                {(checkIn || response) && <>
                  <h4 className="detail-heading">Check-in</h4>
                  <dl className="detail-list">
                    {checkIn && <>
                      <dt>Last sent</dt>
                      <dd>{checkInLabel(checkIn, now)} · {ago(checkIn.sentAt, now)}{checkIn.reason && <><br />{checkIn.reason}</>}</dd>
                    </>}
                    {response && <>
                      <dt>Last reply</dt>
                      <dd className={response.status === "help" ? "danger" : "okay"}>
                        {response.status === "help" ? "Needs help" : "OK"} · {new Date(response.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</dd>
                    </>}
                  </dl>
                </>}
              </details>
            </article>
          );
        })}
      </section>
      <section className="panel leader-gps">
        <p>
          <strong>Your radio GPS</strong> · {leaderFresh ? "current" : state.gpsFix ? "stale or no timestamp" : "waiting for a fix"}
          {state.gpsFix && state.gpsLat != null && state.gpsLon != null &&
            <span className="gps-coordinates"> · {state.gpsLat.toFixed(5)}, {state.gpsLon.toFixed(5)}</span>}
        </p>
        <p>{limit ? `Distance alert beyond ${limit} m.` : "Distance alerts are off."}
          {compass.supported && (compass.enabled ? " Compass on." : " Compass off.")} Change these in Settings.</p>
        {compass.heading != null && <p>Hold the phone flat. Each arrow points relative to the top of the phone.</p>}
      </section>
      {place(distanceSection, settingsHosts?.distance)}
      {place(compassSection, settingsHosts?.compass)}
      {place(alertsSection, settingsHosts?.alerts)}
    </>
  );
}
