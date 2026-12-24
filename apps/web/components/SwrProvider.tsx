"use client";
import { SWRConfig } from "swr";

export function SwrProvider({ children }: { children: React.ReactNode }) {
  return <SWRConfig value={{ dedupingInterval: 4000, keepPreviousData: true }}>{children}</SWRConfig>;
}
