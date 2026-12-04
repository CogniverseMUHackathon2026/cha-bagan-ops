import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LogoMark } from "@/components/brand";
import { LoginForm } from "@/components/login-form";
import { getSessionUser, safeNext } from "@/server/auth/session";

type SP = Promise<{ next?: string }>;

export default function LoginPage({ searchParams }: { searchParams: SP }) {
  return (
    <div className="grid min-h-dvh place-items-center px-6">
      <div className="w-full max-w-[380px]">
        <div className="mb-6 flex items-center gap-2.5">
          <LogoMark size={32} />
          <div className="leading-tight">
            <div className="text-[15px] font-semibold tracking-[-0.02em] text-ink">Cha-Bagan Ops</div>
            <div className="text-[12px] text-ink-3">Incident commander · sign in</div>
          </div>
        </div>
        <Suspense fallback={<div className="card skeleton h-[260px]" />}>
          <Login searchParams={searchParams} />
        </Suspense>
      </div>
    </div>
  );
}

async function Login({ searchParams }: { searchParams: SP }) {
  const { next } = await searchParams;
  const target = safeNext(next);
  let signedIn = false;
  let storeError: string | null = null;
  try {
    signedIn = (await getSessionUser()) !== null;
  } catch {
    storeError = "The platform's state store is unreachable, so nobody can sign in. Start Postgres (pnpm db:up) and reload.";
  }
  if (signedIn) redirect(target);
  const demo = process.env.NODE_ENV !== "production" && process.env.AUTH_DEMO_USERS !== "off";
  return <LoginForm next={target} storeError={storeError} demoHint={demo} />;
}
