"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ExcursionAppClient, type AppState } from "@/lib/ble/app-client";
import type { RadioSetup } from "@/lib/meshtastic/setup";
import { isNativeShell } from "@/lib/ble/create-transport";
import { rememberedNativeBeaconName } from "@/lib/ble/native-transport";
import type { BlePeer } from "@/lib/ble/transport";
import { addPeer } from "@/lib/ble/setup-other";
import { rememberedBeaconName } from "@/lib/ble/web-bluetooth-transport";

export function useExcursion() {
  const clientRef = useRef<ExcursionAppClient | null>(null);
  if (!clientRef.current) clientRef.current = new ExcursionAppClient();
  const client = clientRef.current;

  const [state, setState] = useState<AppState>(() => client.getState());
  const [rememberedName, setRememberedName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendingCheckIns, setSendingCheckIns] = useState(false);
  const [connectedPeer, setConnectedPeer] = useState<BlePeer | null>(null);
  const [peers, setPeers] = useState<BlePeer[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    if (isNativeShell()) setRememberedName(rememberedNativeBeaconName());
    else void rememberedBeaconName().then(setRememberedName);
    return client.subscribe(setState);
  }, [client]);

  useEffect(() => {
    return () => {
      void client.disconnect();
    };
  }, [client]);

  /** Scan for radios. Resolves with every radio found, for callers that act on the result. */
  const lookForDevices = useCallback(async (): Promise<BlePeer[]> => {
    setScanning(true);
    setScanError(null);
    setPeers([]);
    let found: BlePeer[] = [];
    try {
      await client.scanForDevices((peer) => {
        const next = addPeer(found, peer);
        if (next === found) return;
        found = next;
        setPeers(found);
      });
    } catch (error) {
      setScanError(error instanceof Error ? error.message : "Could not look for devices.");
    } finally {
      setScanning(false);
    }
    return found;
  }, [client]);

  const connectPeer = useCallback(
    async (peer: BlePeer) => {
      setBusy(true);
      try {
        if (client.getState().mode !== "idle") await client.disconnect();
        setConnectedPeer(peer);
        await client.connectDevice("beacon", undefined, false, peer);
        setRememberedName(peer.name);
      } catch {
        // The client stores the message on state.error.
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const connectBeacon = useCallback(
    async (remembered = false) => {
      setBusy(true);
      try {
        setConnectedPeer(null);
        await client.connectDevice("beacon", undefined, remembered);
        if (isNativeShell()) setRememberedName(rememberedNativeBeaconName());
        else setRememberedName(await rememberedBeaconName());
      } catch {
        // The client stores the message on state.error.
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const leave = useCallback(async () => {
    await client.disconnect();
  }, [client]);

  const checkIn = useCallback(
    async (targets: number[]) => {
      setBusy(true);
      setSendingCheckIns(true);
      try {
        await client.sendGroupCheckIn(targets);
      } finally {
        setSendingCheckIns(false);
        setBusy(false);
      }
    },
    [client],
  );

  const applySetup = useCallback(async (setup: RadioSetup) => {
    setBusy(true);
    try {
      await client.applySetup(setup);
    } finally {
      setBusy(false);
    }
  }, [client]);

  const rename = useCallback(async (name: string, shortName: string) => {
    setBusy(true);
    try {
      await client.rename(name, shortName);
    } finally {
      setBusy(false);
    }
  }, [client]);

  const requestPosition = useCallback(async (targetId: number) => {
    setBusy(true);
    try {
      await client.requestPosition(targetId);
    } finally {
      setBusy(false);
    }
  }, [client]);

  return {
    state,
    applySetup,
    rename,
    requestPosition,
    sendReply: client.sendReply.bind(client),
    rememberedName,
    busy,
    sendingCheckIns,
    cancelQueuedCheckIns: () => client.cancelQueuedCheckIns(),
    peers,
    connectedPeer,
    scanning,
    scanError,
    lookForDevices,
    connectPeer,
    connectBeacon,
    leave,
    checkIn,
    dismissError: () => client.dismissError(),
  };
}
