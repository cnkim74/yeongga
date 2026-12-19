import Link from "next/link";
import { PageHeroBg } from "@/components/PageHeroBg";
import { AboutTabs } from "@/components/AboutTabs";
import {
  JEONGGWAN,
  JEONGGWAN_BUCHIK,
  JEONGGWAN_HISTORY,
  JEONGGWAN_TITLE,
} from "@/lib/jeonggwan";

export const dynamic = "force-static";

export const metadata = {
  title: "정관 — 영가회",
  description: "사단법인 영가회 정관 전문.",
};

function Lines({ lines }: { lines: string[] }) {
  return (
    <div className="space-y-1.5 text-[var(--color-ink-soft)] leading-relaxed">
      {lines.map((line, i) => (
        <p key={i} className={/^\d+\./.test(line.trim()) ? "pl-5" : undefined}>
          {line}
        </p>
      ))}
    </div>
  );
}

export default function JeonggwanPage() {
  return (
    <>
      <section className="relative overflow-hidden bg-[var(--color-bg-soft)] pt-40 pb-16 sm:pb-20">
        <PageHeroBg page="about" />
        <div className="relative mx-auto max-w-4xl px-6">
          <div className="kicker text-[var(--color-ink-mute)] mb-5">ABOUT · 定款</div>
          <h1 className="display text-5xl sm:text-7xl mb-6">정관</h1>
          <p className="text-xl sm:text-2xl text-[var(--color-ink-soft)] max-w-2xl leading-relaxed">
            {JEONGGWAN_TITLE}
          </p>
          <p className="mt-3 font-mono tabular-nums text-[var(--color-ink-mute)]">
            {JEONGGWAN_HISTORY.join(" · ")}
          </p>
        </div>
      </section>

      <AboutTabs current="jeonggwan" />

      <section className="bg-[var(--color-paper)] py-16 sm:py-24">
        <div className="mx-auto max-w-3xl px-6">
          {JEONGGWAN.map((ch) => (
            <div key={ch.no} className="mb-12">
              <h2 className="display-md text-2xl sm:text-3xl mb-5">
                {ch.no} {ch.title}
              </h2>
              <div className="space-y-7">
                {ch.articles.map((a) => (
                  <div key={a.no}>
                    <h3 className="mb-2 text-lg font-semibold">
                      {a.no} ({a.title})
                    </h3>
                    <Lines lines={a.body} />
                  </div>
                ))}
              </div>
            </div>
          ))}

          <div className="mb-12">
            <h2 className="display-md text-2xl sm:text-3xl mb-5">부 칙</h2>
            <div className="space-y-7">
              {JEONGGWAN_BUCHIK.map((a) => (
                <div key={a.no}>
                  <h3 className="mb-2 text-lg font-semibold">
                    {a.no}({a.title})
                  </h3>
                  <Lines lines={a.body} />
                  {a.table && (
                    <table className="mt-3 w-full text-sm border-t border-[var(--color-rule)]">
                      <thead>
                        <tr className="text-left text-[var(--color-ink-mute)] border-b border-[var(--color-rule)]">
                          <th className="py-2 pr-4 font-medium">직위</th>
                          <th className="py-2 pr-4 font-medium">성명</th>
                          <th className="py-2 font-medium">임기</th>
                        </tr>
                      </thead>
                      <tbody>
                        {a.table.map(([pos, name, term]) => (
                          <tr key={name} className="border-b border-[var(--color-rule)]">
                            <td className="py-2 pr-4">{pos}</td>
                            <td className="py-2 pr-4">{name}</td>
                            <td className="py-2">{term}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              ))}
            </div>
          </div>

          <p className="text-sm leading-relaxed text-[var(--color-ink-mute)]">
            원문 그대로 옮겼습니다. 부칙 제5조 표의 생년월일과 주소는 싣지 않았습니다.{" "}
            <Link href="/board" className="underline hover:text-[var(--color-ink)]">
              원문(hwp)은 자료실 〈27년 회칙과 정관〉
            </Link>
          </p>
        </div>
      </section>
    </>
  );
}
