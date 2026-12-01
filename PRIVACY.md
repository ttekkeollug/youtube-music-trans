# 개인정보처리방침 — 스텔 커버곡 유튜브 노래방

시행일: 2026년 12월 1일

'스텔 커버곡 유튜브 노래방'(이하 "확장 프로그램")은 유튜브 노래 자막 아래에 가사 발음을 한글로 보여 주고, MR 모드·노래방 모드를 제공하는 크롬 확장 프로그램입니다. 이 문서는 확장 프로그램이 어떤 정보를 다루고, 어디에 보내거나 저장하는지 설명합니다.

## 1. 요약

- 개발자는 별도의 서버를 운영하지 않으며, 이용자의 개인정보를 수집·보관·판매하지 않습니다.
- 마이크 소리, 영상 소리, 불러온 MR 파일은 이용자의 컴퓨터 안에서만 처리되며 어디에도 전송·저장되지 않습니다.
- 광고, 이용 통계(분석) 도구, 추적 기술을 사용하지 않습니다.
- 기능을 위해 아래 2항의 외부 서비스에 꼭 필요한 정보(가사 문장, 노래 제목 등)만 보냅니다.

## 2. 외부로 보내는 정보

| 받는 곳 | 보내는 정보 | 목적 |
|---|---|---|
| Google 번역 (translate.googleapis.com) | 화면에 표시할 자막·가사 문장 | 가사 발음(로마자)과 한국어 번역을 얻기 위해 |
| LRCLIB (lrclib.net) | 노래 제목·가수 이름 등 검색어 | 가사와 가사 시간 정보를 찾기 위해 |
| Hugging Face (huggingface.co) | 모델 파일 요청 (이용자 정보 없음) | AI MR 모델(약 180MB)을 처음 한 번 내려받기 위해. 이용자가 'AI 모델 받기'를 눌렀을 때만 |
| YouTube (www.youtube.com) | 이용자가 이미 로그인한 유튜브에 대한 일반 페이지 요청 | ① 스텔라이브 관련 채널 구독 여부 확인(구독자 전용 기능 잠금 해제) ② 재생목록·자동재생의 다음 곡 제목 확인(가사 미리 준비) |

- 위 요청에는 인터넷 통신의 특성상 이용자의 IP 주소 등 일반적인 접속 정보가 각 서비스에 전달될 수 있으며, 그 처리는 각 서비스의 개인정보처리방침을 따릅니다.
- 구독 여부 확인 결과(구독 완료 여부, 아직 구독하지 않은 채널 목록)는 이용자의 브라우저에만 저장되며 개발자나 제3자에게 보내지 않습니다.

## 3. 이용자 기기 안에서만 처리하는 정보

- **마이크 소리**: 노래방 모드를 켰을 때만 사용하며, 음정을 실시간으로 계산해 점수를 매기는 데에만 씁니다. 녹음하거나 저장하거나 전송하지 않습니다. 노래방 모드를 끄면 마이크 사용을 멈춥니다.
- **영상 소리**: MR 모드에서 보컬을 줄이거나 AI로 분리하기 위해 이용자의 컴퓨터 안에서만 처리합니다. 유튜브가 재생을 위해 내려받은 오디오를 잠시 메모리에 두고 처리하며, 파일로 저장하거나 전송하지 않습니다.
- **MR 파일**: 이용자가 직접 고른 파일을 원곡과 맞추기 위해 컴퓨터 안에서만 읽습니다. 업로드하지 않습니다.
- **AI 분리**: AI 모델은 확장 프로그램 내부 페이지에서 이용자의 그래픽카드(또는 CPU)로 실행됩니다.

## 4. 브라우저에 저장하는 정보

| 저장 위치 | 내용 |
|---|---|
| 크롬 동기화 저장소 (chrome.storage.sync) | 설정값(자막 표시, MR 방식·강도, 곡 끝 점수 확인 시간, 단축키 등), 선택한 마이크의 장치 ID와 이름, AI 모델 내려받기 동의 여부 |
| 크롬 로컬 저장소 (chrome.storage.local) | 영상별로 찾은 가사와 발음 변환 결과(다시 찾지 않기 위한 임시 저장), 영상별 가사 싱크 조정값, 구독 여부 확인 결과 |
| 확장 프로그램 캐시 저장소 | AI MR 모델 파일 |

- 크롬 동기화 저장소의 설정값은 이용자가 크롬 동기화를 켠 경우 Google 계정을 통해 이용자의 다른 기기와 동기화될 수 있습니다.
- 위 정보는 확장 프로그램을 삭제하면 함께 지워집니다. 크롬 설정의 인터넷 사용 기록 삭제(쿠키 및 기타 사이트 데이터)로도 지울 수 있습니다.

## 5. 권한을 쓰는 이유

- **storage**: 4항의 설정과 임시 저장을 위해 사용합니다.
- **translate.googleapis.com, lrclib.net 접근**: 2항의 발음 변환과 가사 검색을 위해 사용합니다.
- **youtube.com에서 실행**: 유튜브 플레이어에 자막·버튼·설정 팝업을 표시하고, 2항의 구독 여부와 다음 곡 정보를 확인하기 위해 사용합니다.
- **마이크**: 노래방 모드를 처음 켤 때 브라우저가 권한을 묻습니다. 3항 외의 용도로 쓰지 않습니다.

## 6. 제3자 제공·판매

확장 프로그램은 이용자 정보를 판매하거나, 광고·신용 평가 등 확장 프로그램의 기능과 관계없는 목적으로 이전하지 않습니다. 2항에 적은 외부 서비스 요청 외에는 어떤 정보도 제3자에게 제공하지 않습니다.

이 확장 프로그램이 이용자 데이터를 사용·이전하는 방식은 Chrome 웹 스토어 사용자 데이터 정책(제한적 사용 요건 포함)을 따릅니다.

## 7. 아동

확장 프로그램은 아동을 대상으로 하지 않으며, 아동의 개인정보를 알면서 수집하지 않습니다.

## 8. 변경

이 방침이 바뀌면 이 문서를 고치고 위의 시행일을 새로 적습니다.

## 9. 문의

궁금한 점은 GitHub 저장소의 Issues로 알려 주세요.
https://github.com/ttekkeollug/youtube-music-trans/issues

---

## Privacy Policy (English summary)

Effective: December 1, 2026

- The developer runs no servers and does not collect, store, or sell personal data. No analytics, ads, or tracking.
- Microphone audio (karaoke scoring), video audio (MR / AI vocal separation), and user-selected MR files are processed only on the user's device and are never recorded, stored, or transmitted.
- To provide features, the extension sends only what is needed to: Google Translate (lyric/caption lines, for pronunciation and translation), LRCLIB (song title/artist search terms, for lyrics), Hugging Face (a one-time AI model download, only after the user opts in), and YouTube (regular page requests within the user's existing YouTube session, to check subscription status to specific channels and to read the next video's title). Subscription check results stay in the user's browser.
- Settings (including the chosen microphone's device ID and name) are stored in chrome.storage.sync; lyric caches, per-video sync offsets, and subscription check results in chrome.storage.local; the AI model in the extension's cache storage. All are removed when the extension is uninstalled.
- The use and transfer of user data complies with the Chrome Web Store User Data Policy, including the Limited Use requirements.
- Contact: https://github.com/ttekkeollug/youtube-music-trans/issues
