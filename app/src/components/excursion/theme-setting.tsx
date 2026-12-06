"use client";

import { useEffect, useState } from "react";

export type Theme = "system" | "light" | "dark";
const THEME_KEY = "excursion-theme";

function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

/** Light, Dark, or Follow phone (the default). Saved on this phone. */
export function ThemeSetting() {
  // Read after the page loads: the page is pre-built without this phone's saved theme.
  const [theme, setTheme] = useState<Theme | null>(null);
  useEffect(() => setTheme(readTheme()), []);

  function choose(next: Theme) {
    setTheme(next);
    try {
      if (next === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, next);
    } catch {
      /* storage unavailable: the choice lasts until the app closes */
    }
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
  }

  return (
    <section className="panel">
      <h2>Theme</h2>
      <div className="segmented" role="radiogroup" aria-label="Theme">
        {([["system", "Follow phone"], ["light", "Light"], ["dark", "Dark"]] as const).map(([value, label]) => (
          <button key={value} role="radio" aria-checked={theme === value}
            className={theme === value ? "" : "secondary"} onClick={() => choose(value)}>
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
