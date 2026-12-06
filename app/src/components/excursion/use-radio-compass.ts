"use client";

import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { useEffect, useState } from "react";

type Heading = { degrees?: number; status?: string };
const compass = registerPlugin<{
  start(): Promise<void>;
  stop(): Promise<void>;
  addListener(event: "heading", listener: (sample: Heading) => void): Promise<PluginListenerHandle>;
}>("ExcursionCompass");

export function useRadioCompass() {
  const [enabled, setEnabled] = useState(false);
  const [sample, setSample] = useState<Heading>({});
  const supported = Capacitor.isNativePlatform();

  useEffect(() => {
    if (!enabled || !supported) return;
    let disposed = false;
    let handle: PluginListenerHandle | undefined;
    setSample({ status: "Waiting for the iPhone compass…" });
    void (async () => {
      try {
        const listener = await compass.addListener("heading", (next) => {
          if (!disposed) setSample(next);
        });
        if (disposed) {
          await listener.remove();
          return;
        }
        handle = listener;
        await compass.start();
      } catch (error) {
        if (!disposed) setSample({ status: error instanceof Error ? error.message : "Compass unavailable." });
      }
    })();
    return () => {
      disposed = true;
      void handle?.remove().catch(() => undefined);
      void compass.stop().catch(() => undefined);
    };
  }, [enabled, supported]);

  return {
    heading: enabled ? sample.degrees ?? null : null,
    status: enabled ? sample.status : null,
    supported,
    enabled,
    toggle: () => setEnabled((value) => !value),
  };
}
