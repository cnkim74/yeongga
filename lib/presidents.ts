// 역대 영가회 회장 명단 — "회장별 검색" 대표 메뉴에 사용.
// 각 회장의 시기 기록을 모으는 방식:
//  - slugPrefix: slug 가 이 접두사로 시작하는 글(예: "5dae-") = 그 회장 시기의 정리된 기록
//  - keyword: 정리된 슬러그가 아직 없는 회장은 이름으로 검색해 관련 글을 모음
// current: 현직 회장 표시.
//
// 1~7대는 《영가회 40년사》의 편별 표제로 확인 —
//   초대 김해길 p27 / 2대 류목기 p55 / 3대 금창태 p103 / 4대 허동진 p131 /
//   5대 류종묵 p180 / 6대 김봉구 p239·249 / 7대 김계동 p285.
// 8·9대는 40년사 이후라 《영가회보》 근거 —
//   8-1호 5면 〈영가회 40년〉(7대 2017~2021, 8대 문상부 2021~), 9-1호 박대섭 9대 취임.
// 2026-11-15 재임 기간을 영가회 연혁 수정 요청대로 고침(2대 1998~, 6대 2014.1.1~2017.5.26,
//   7대 2017.5.27~2020.6, 8대 2020.6~2025.2.5, 9대 2025.2.6~).
// 2026-12-30 6대 시작을 2015.1.9 로 바로잡음(사용자 요청) — 40년사 239쪽 "2015년 1월 9일 취임".

export type President = {
  id: string; // URL 파라미터용 식별자 (?president=<id>)
  dae: number;
  name: string;
  hanja?: string;
  term: string;
  slugPrefix?: string;
  keyword?: string;
  current?: boolean;
  // late: 작고한 회장 — 사진 위에 '故' 표기(2026-11-23 사무국 요청: 1대·3대).
  late?: boolean;
  // 액자 사진 — public/presidents/NN.jpg (3:4, 480×640).
  // 1~8대는 《영가회 회원수첩》 역대회장 면(8~10쪽)의 이름 붙은 증명사진,
  // 9대는 2026-12-09 사용자가 준 새 증명사진(원본 자료/회장사진/)으로 교체 — 09.jpg(3:4)와
  // 인사말용 public/brand/president-9dae.jpg(정사각)를 같은 원본에서 잘랐다. 이전 사진은 자료/회장사진/9대_이전/.
  // 2026-12-19 "너무 어둡다"는 민원으로 두 사진의 하늘색 배경을 흰색으로 바꿈(사람은 그대로). 바꾸기 전 파일은 자료/회장사진/9대_배경파랑/.
  // 2026-12-23 "밝은 사진으로" 요청 — 같은 사진의 밝기를 올리고 얼굴의 푸른 기를 줄임. 바꾸기 전 파일은 자료/회장사진/9대_배경흰색_보정전/.
  photo?: string;
};

export const presidents: President[] = [
  { id: "1dae", dae: 1, name: "김해길", hanja: "金海吉", term: "1977~1998", slugPrefix: "1dae-", late: true, photo: "/presidents/01.jpg" },
  { id: "2dae", dae: 2, name: "류목기", hanja: "柳穆基", term: "1998~2002", slugPrefix: "2dae-", photo: "/presidents/02.jpg" },
  { id: "3dae", dae: 3, name: "금창태", hanja: "琴昌泰", term: "2003~2006", slugPrefix: "3dae-", late: true, photo: "/presidents/03.jpg" },
  { id: "4dae", dae: 4, name: "허동진", hanja: "許東珍", term: "2007~2010", slugPrefix: "4dae-", photo: "/presidents/04.jpg" },
  { id: "5dae", dae: 5, name: "류종묵", hanja: "柳鍾默", term: "2011~2014", slugPrefix: "5dae-", photo: "/presidents/05.jpg" },
  { id: "6dae", dae: 6, name: "김봉구", hanja: "金鳳求", term: "2015~2017", slugPrefix: "6dae-", photo: "/presidents/06.jpg" },
  { id: "7dae", dae: 7, name: "김계동", hanja: "金啓東", term: "2017~2020", slugPrefix: "7dae-", photo: "/presidents/07.jpg" },
  { id: "8dae", dae: 8, name: "문상부", term: "2020~2025", keyword: "문상부", photo: "/presidents/08.jpg" },
  { id: "9dae", dae: 9, name: "박대섭", term: "2025~현재", keyword: "박대섭", current: true, photo: "/presidents/09-natural.jpg" },
];

export function getPresident(id: string): President | undefined {
  return presidents.find((p) => p.id === id);
}
