"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";

const KEY = "gt-theme";

/** Dark or light, chosen per device and remembered. The page is painted in the saved theme before it shows (see the root layout). */
export default function ThemeToggle() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  useEffect(() => { setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark"); }, []);
  function flip() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (next === "light") document.documentElement.dataset.theme = "light"; else delete document.documentElement.dataset.theme;
    try { window.localStorage.setItem(KEY, next); } catch { /* private window: lasts until the tab closes */ }
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next === "light" ? "#eef0f3" : "#050506");
  }
  return (
    <button type="button" className="btn btn-ghost btn-sm nav-link" onClick={flip} title={theme === "dark" ? "Switch to the light look" : "Switch to the dark look"} aria-label={theme === "dark" ? "Switch to the light look" : "Switch to the dark look"}>
      {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
    </button>
  );
}
