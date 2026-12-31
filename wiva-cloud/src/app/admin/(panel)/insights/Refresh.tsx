"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function Refresh() {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) router.refresh(); }, 60000);
    return () => window.clearInterval(timer);
  }, [router]);
  return null;
}
