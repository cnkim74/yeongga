/**
 * 긴 줄표(—, 모양이 같은 ―)를 짧은 줄표(-)로 바꾼다 (2026-12-24 사용자 요청).
 */
export function hyphenate(s: string): string {
  return s.replace(/[—―]/g, "-");
}

/**
 * 마크다운 본문용. 줄 맨 앞의 "— 출처" 를 그냥 "- 출처" 로 바꾸면 목록으로 읽히므로
 * 그 자리만 "\- " 로 적어 화면에는 줄표 하나로 보이게 한다.
 */
export function hyphenateMarkdown(md: string): string {
  return md
    .split("\n")
    .map((line) =>
      hyphenate(line.replace(/^((?:\s*>)*\s*(?:(?:[-*+]|\d+[.)])\s+)*)[—―](?=\s|$)/, "$1\\-"))
    )
    .join("\n");
}

/** <p> 로만 감싸 저장된 마크다운(lib/markdown.ts 참고)용 — 문단 맨 앞의 줄표도 목록이 되지 않게 한다. */
export function hyphenateWrappedMarkdown(html: string): string {
  return hyphenate(html.replace(/(<p[^>]*>|<br\s*\/?>)(\s*)[—―](?=\s)/gi, "$1$2\\-"));
}
