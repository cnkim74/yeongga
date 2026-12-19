// 소개 전환 탭 — 회장 인사말 · 역대회장 · 회칙 · 정관 · 상생지원위원회 · 아카이브 사용방법
import Link from "next/link";

const TABS = [
  { key: "greeting", href: "/about/greeting", label: "회장 인사말" },
  { key: "presidents", href: "/about/presidents", label: "역대회장" },
  { key: "hoechik", href: "/about/hoechik", label: "회칙" },
  { key: "jeonggwan", href: "/about/jeonggwan", label: "정관" },
  { key: "sangsaeng", href: "/about/sangsaeng", label: "상생지원위원회" },
  { key: "about", href: "/about", label: "아카이브 사용방법" },
] as const;

export function AboutTabs({
  current,
}: {
  current: "about" | "greeting" | "presidents" | "hoechik" | "jeonggwan" | "sangsaeng";
}) {
  return (
    <nav
      aria-label="소개 분류"
      className="border-y border-[var(--color-rule)] bg-[var(--color-bg-soft)]"
    >
      <div className="mx-auto max-w-4xl px-6 flex gap-2 overflow-x-auto no-scrollbar">
        {TABS.map((t) => {
          const active = t.key === current;
          return (
            <Link
              key={t.key}
              href={t.href}
              aria-current={active ? "page" : undefined}
              className={`relative whitespace-nowrap px-5 py-4 text-base font-medium transition ${
                active
                  ? "text-[var(--color-ink)]"
                  : "text-[var(--color-ink-mute)] hover:text-[var(--color-ink)]"
              }`}
            >
              {t.label}
              {active && (
                <span
                  className="absolute bottom-0 left-1/2 -translate-x-1/2 h-[2px] w-10 bg-[var(--color-ink)]"
                  aria-hidden="true"
                />
              )}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
