"use client";

import { createContext, useContext } from "react";
import type { Staff } from "@/lib/types";

const StaffContext = createContext<Staff | null>(null);

export function StaffProvider({ staff, children }: { staff: Staff; children: React.ReactNode }) {
  return <StaffContext.Provider value={staff}>{children}</StaffContext.Provider>;
}

export function useStaff(): Staff {
  const s = useContext(StaffContext);
  if (!s) throw new Error("useStaff must be used inside StaffProvider");
  return s;
}
