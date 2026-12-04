import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import { Sidebar, Topbar } from "@/components/shell";
import { getSessionUser } from "@/server/auth/session";
import type { Principal } from "@/server/auth/principal";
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
  return readFixtureIndex().scenarios.filter((s) => s.replayable !== false).map((s) => ({ id: s.id, title: s.title }));
}

/** The signed-in person, or null (signed out, or the store is unreachable): the shell is only shown to someone signed in. */
async function shellUser(): Promise<Principal | null> {
  try {
    return await getSessionUser();
  } catch {
    return null;
  }
}

async function SignedInSidebar() {
  return (await shellUser()) ? <Sidebar /> : null;
}

async function SignedInTopbar({ catalog }: { catalog: { id: string; title: string }[] }) {
  const user = await shellUser();
  return user ? <Topbar catalog={catalog} user={user} /> : null;
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const items = await catalog();
  return (
    <html lang="en" suppressHydrationWarning className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh">
        <div className="flex">
          <Suspense fallback={null}>
            <SignedInSidebar />
          </Suspense>
          <div className="min-w-0 flex-1">
            <Suspense fallback={<div className="h-14 border-b border-line" />}>
              <SignedInTopbar catalog={items} />
            </Suspense>
            <main className="relative">{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}
