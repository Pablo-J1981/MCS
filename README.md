# 🚗 오늘의 운전수 — 공용차량 출퇴근 운전수 추첨 게임

프로젝트 공용차량의 출퇴근 운전수를 **게임으로 추첨**하는 모바일 웹앱입니다. 팀원 6명이 각자 휴대폰으로 링크에 접속해 사용합니다.

## ✅ 구현된 기능
| 기능 | 설명 |
|---|---|
| 로그인 | 이름 선택 + 4자리 PIN (처음 입장할 때 생성). 장난 방지용이며 보안 인증은 아님 |
| 회차 | 월 퇴근 / 화·수·목 출근+퇴근 / 금 출근 → **주 8회** |
| 🎤 바통 터치 | **직전 회차 당첨자**만 다음 회차 추첨 버튼을 누를 수 있음. 첫 추첨은 관리자(관리자가 없으면 누구나) |
| 관리자 대리 진행 | 관리자는 언제든 진행자 대신 추첨 가능 (진행자가 불참하거나 명단에서 빠진 경우) |
| 게임 3종 | 🏇 경마(꼴찌 당첨) · 🎡 룰렛 · 🃏 카드 뒤집기(🚗 카드 당첨) · 🎁 랜덤 |
| 🎬 다시보기 | 결과를 seed와 함께 **먼저 저장**하고 연출을 재생 → 다른 휴대폰에서도 똑같은 경기 재생. 새로고침으로 결과를 바꿀 수 없음 |
| 🛡️ 면제권 | 1인 **월 1회**(매월 1일 자동 충전). 당첨 본인만 사용 가능, 사용하면 본인을 빼고 같은 게임으로 **즉시 재추첨**. 재추첨 당첨자도 연쇄 사용 가능. 다음 회차 추첨이 시작되거나 날짜가 지나면 사용 불가 |
| 🏖 불참 | 본인(관리자는 누구든) 기간 + 종일/출근/퇴근으로 등록. 해당 회차 후보에서 자동 제외 |
| 🎌 휴무 | 관리자가 배차표 칸을 눌러 공휴일 휴무로 지정 |
| 밀린 회차 | 추첨을 못 한 회차가 있으면 다음 날에도 순서대로 진행 |
| 📅 배차표 | 주간 표, 진행률, 지난주/다음 주 이동, 칸을 누르면 상세(라운드·면제 이력) |
| 📸 공유 | 8회가 모두 확정되면 배차표 PNG 이미지 생성 → 휴대폰 공유창(카톡) 또는 저장. 텍스트 복사도 가능 |
| 🏆 명예의 전당 | 운전왕, 행운아, 철인, 경마 꼴찌왕, 면제권 장인, 바통 MC, 연속 당첨 + 랭킹 그래프와 상세 통계 (이번 달 / 전체) |
| 관리 | 관리자 지정·넘기기, 시작일 설정, 운전자 추가·제외·복귀, PIN 초기화, 결과 취소 |
| 실시간성 | 20초마다, 그리고 앱으로 돌아올 때 자동 새로고침 |

## 📂 구조
- `index.html`: 진입점 (하단 탭: 오늘 추첨 / 배차표 / 명예의 전당 / 관리)
- `css/style.css`: 모바일 우선 스타일
- `js/supabase-config.js`: Supabase URL / Key 설정 파일
- `js/core.js`: 날짜·회차 계산, seed 난수, PIN 해시, Supabase REST API, 효과음
- `js/games.js`: 경마·룰렛·카드 게임 (seed로 결과가 정해짐)
- `js/app.js`: 화면 렌더링과 앱 로직
- `supabase_setup.sql`: Supabase 테이블 및 RLS 정책 생성 SQL

## 🗄 데이터 (Supabase)
- `drivers`: id(uuid), name, pin_hash, active, sort, created_at
- `draws`: id(uuid), slot_key(`YYYY-MM-DD_AM|PM`), week_key, date, slot, status(done/holiday), winner, host, rounds(JSON: game, seed, participants, loser, exempted, by), drawn_at, created_at
- `absences`: id(uuid), name, date, slot(ALL/AM/PM), reason, created_at
- `settings`: id(uuid), key/value (`admin`, `start_key`), created_at
- 브라우저 localStorage에는 로그인 정보(`dl_me`), 확인한 결과(`dl_seen`, `dl_ack`), 효과음 설정(`dl_sound`)만 저장합니다.

## 🚀 Supabase 연동 및 배포 방법
1. Supabase 프로젝트 생성 후 **SQL Editor**에서 `supabase_setup.sql` 전체를 실행해 테이블과 RLS 정책을 생성합니다.
2. Supabase **Project Settings > API**에서 Project URL과 `anon` (또는 `sb_publishable_...`) 키를 확인해 `js/supabase-config.js`에 입력합니다.
3. GitHub Pages 등 정적 호스팅에 업로드합니다. (PIN은 장난 방지 수준이며 브라우저 코드만으로는 완벽한 보안이 불가능합니다.)
4. 첫 접속 때 본인(관리자)이 "관리자 되기"를 누르고 첫 추첨을 진행합니다.
