import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.SITE_URL || "http://localhost:4000"),
  title: "tally — 今日の残高を、楽しみに開く",
  description: "家計、資産、日々の記録をひとつに。毎日の資産管理を楽しく見るアプリ",
  manifest: "/manifest.webmanifest",
  icons: { icon: "/tally-receipt-192.png", shortcut: "/tally-receipt-192.png", apple: [{ url: "/tally-receipt-180.png", sizes: "180x180", type: "image/png" }] },
  appleWebApp: { capable: true, title: "tally", statusBarStyle: "default" },
  openGraph: { title: "tally", description: "今日の残高を、楽しみに開く。", images: ["/og.png"] },
  twitter: { card: "summary_large_image", title: "tally", description: "今日の残高を、楽しみに開く。", images: ["/og.png"] },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ja"><body>{children}</body></html>;
}
