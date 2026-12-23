// Optional personal header (Settings → Header): a logo, a centre image and a word either side of it.
// Stored with the paper account on the server, so it stays out of the code.
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export type Brand = { logo?: string; center?: string; left?: string; right?: string };

export function useBrand() {
  const { data } = useQuery({ queryKey: ["brand"], queryFn: () => api.get<Brand>("/api/brand"), staleTime: Infinity });
  const brand = data ?? {};
  const words = !!(brand.left || brand.right);
  useEffect(() => {                                   // a display face with Devanagari, loaded only when words are set
    if (!words || document.getElementById("brand-font")) return;
    const l = document.createElement("link");
    l.id = "brand-font"; l.rel = "stylesheet";
    l.href = "https://fonts.googleapis.com/css2?family=Rozha+One&display=swap";
    document.head.appendChild(l);
  }, [words]);
  return brand;
}
