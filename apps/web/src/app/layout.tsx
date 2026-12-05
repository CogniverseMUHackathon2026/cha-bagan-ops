import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import { Sidebar, Topbar } from "@/components/shell";
import { readFixtureIndex } from "@/server/scenarios";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Cha-Bagan Ops — incident commander for Kolapata Pay",
  description: "Measures what users felt, finds the change that caused it, and only acts when it is safe.",
};

// Set the theme before first paint so there is no flash of the wrong theme.
const themeScript = `(function(){try{var t=localStorage.getItem('theme');if(!t){t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.dataset.theme=t}catch(e){}})()`;

async function catalog() {
  "use cache";
  return readFixtureIndex().scenarios.filter((s) => s.replayable !== false || s.live).map((s) => ({ id: s.id, title: s.title, ...(s.live ? { live: true } : {}) }));
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const items = await catalog();
  return (
    <html lang="en" suppressHydrationWarning className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        {/* suppressHydrationWarning: browser extensions rewrite <head> scripts before React loads. */}
        <script suppressHydrationWarning dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh">
        <div className="flex">
          <Suspense fallback={<div className="h-dvh w-[232px] flex-none border-r border-line" />}>
            <Sidebar catalog={items} />
          </Suspense>
          <div className="min-w-0 flex-1">
            <Suspense fallback={<div className="h-14 border-b border-line" />}>
              <Topbar catalog={items} />
            </Suspense>
            <main className="relative">{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}
