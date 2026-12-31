import { InsightsRuntime } from "@/insights/Choice";
import type { Metadata, Viewport } from "next";
import "@/styles/theme.css";
import "@/styles/layouts.css";

export const metadata: Metadata = {
  title: "WIVA",
  description: "WIVA local network streaming, IPTV, and media library.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "WIVA",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#080b12",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ar" dir="rtl">
      <body>{children}<InsightsRuntime /></body>
    </html>
  );
}

