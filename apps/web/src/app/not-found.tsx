import Link from "next/link";

export const metadata = { title: "Not found · Cha-Bagan Ops" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-[720px] px-8 py-24">
      <div className="eyebrow">404</div>
      <h1 className="display mt-3 text-[34px] text-ink">
        There is no page here. <span className="muted">We won&apos;t guess a similar one.</span>
      </h1>
      <div className="mt-6 flex gap-2">
        <Link href="/" className="btn btn-primary">
          Overview
        </Link>
        <Link href="/incidents" className="btn btn-outline">
          Incidents
        </Link>
      </div>
    </div>
  );
}
