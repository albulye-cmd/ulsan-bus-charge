'use strict';

/**
 * 울산시내버스전기충전현황 — Vercel Serverless Function
 *
 * GET /api/status?depot=all            → 5개 영업소 전체
 * GET /api/status?depot=myeongchon     → 특정 영업소 (yulli|bangeojin|nongso|deokha|myeongchon)
 *
 * 데이터 출처: 한국환경공단_전기자동차 충전소 정보 (공공데이터포털, 무료)
 *   - getChargerInfo   : 충전소·충전기 기본 정보 + 충전기 상태(stat)·상태갱신일시(statUpdDt) 스냅샷.
 *                        요청변수는 pageNo, numOfRows(최대 9999), zcode 뿐이라 zcode=31(울산) 전체를
 *                        한 번 받아 서버에서 5개 영업소 statId 로 걸러 쓴다. (무료 일일 한도 1,000회)
 *   - getChargerStatus : 최근 period(1~10)분 사이 상태가 바뀐 충전기만 주는 '변경분'이고 statId 필터가
 *                        없다(2026-12-29 공공데이터포털 상세기능 기준). 영업소 전체 현황에는 쓸 수 없다.
 *
 * 환경변수
 *   DATA_GO_KR_KEY        공공데이터포털 일반 인증키 (Encoding/Decoding 키 모두 지원)
 *   CACHE_TTL_SECONDS     서버 메모리 캐시 시간 (기본 300초 = 5분)
 *   STATID_<영업소ID>     statId 수동 지정 (예: STATID_BANGEOJIN=LI000339)
 *   AUTO_DISCOVER_STATID  '1' 이면 기본 statId 대신 이름·주소 자동 매칭을 먼저 시도
 *
 * 보안: 응답(본문·헤더)에 인증키 원문, 인코딩 키, 쿼리스트링, 업스트림 오류 원문을 절대 담지 않는다.
 */

const API_BASE = 'https://apis.data.go.kr/B552584/EvCharger';
const API_PATH_INFO = 'getChargerInfo';
const TITLE = '울산시내버스전기충전현황';
const SOURCE = '한국환경공단 전기자동차 충전소 정보 (공공데이터포털)';
const DEFAULT_CACHE_TTL_SECONDS = 300;
const MAX_CACHE_TTL_SECONDS = 3600;
const UPSTREAM_TIMEOUT_MS = 7000; // 업스트림 1회 호출(연결+헤더+본문) 제한
const LIVE_BUDGET_MS = 15000; // 실시간 조회 전체 제한 — maxDuration(30초) 안에서 항상 JSON 으로 응답
const INFO_PAGE_SIZE = 9999; // getChargerInfo numOfRows 최대값
const INFO_MAX_PAGES = 3; // 페이지 안전 상한(최대 29,997행)
const ULSAN_ZCODE = '31';

// ---------------------------------------------------------------------------
// 5개 영업소 설정
//   statId: 2026-12-29 energy.statnorth.kr (한국환경공단 공공데이터 재노출) 에서 확인한 값.
//           값을 비우거나 AUTO_DISCOVER_STATID=1 로 두면 getChargerInfo 자동 탐색을 사용한다.
//   match : 자동 탐색 시 이름/주소로 충전소를 찾는 기준.
// ---------------------------------------------------------------------------
const DEPOTS = [
  {
    id: 'yulli',
    name: '율리차고지',
    short: '율리',
    statId: 'LI000115',
    address: '울산 울주군 청량읍 웅촌로 1263',
    maxKw: 240,
    expected: 21,
    connectorType: '04',
    match: { names: ['율리차고지', '율리'], addr: ['웅촌로 1263'] },
  },
  {
    id: 'bangeojin',
    name: '방어진차고지',
    short: '방어진',
    statId: 'LI000339',
    address: '울산 동구 문현로 120',
    maxKw: 240,
    expected: 10,
    connectorType: '04',
    match: { names: ['방어진차고지', '방어진'], addr: ['문현로 120'] },
  },
  {
    id: 'nongso',
    name: '농소차고지',
    short: '농소',
    statId: 'LI000448',
    address: '울산 북구 호계로 80',
    maxKw: 240,
    expected: 8,
    connectorType: '11',
    match: { names: ['농소차고지', '농소'], addr: ['호계로 80'] },
  },
  {
    id: 'deokha',
    name: '덕하차고지',
    short: '덕하',
    statId: 'LI000113',
    address: '울산 울주군 청량읍 온산로 545',
    maxKw: 400,
    expected: 27,
    connectorType: '04',
    match: { names: ['덕하차고지', '덕하'], addr: ['온산로 545'] },
  },
  {
    id: 'myeongchon',
    name: '명촌차고지',
    short: '명촌',
    statId: 'LI000240',
    address: '울산 북구 산업로 768',
    maxKw: 240,
    expected: 49,
    connectorType: '04',
    match: { names: ['명촌차고지', '명촌'], addr: ['산업로 768'] },
  },
];

const DEPOT_ALIASES = {
  all: 'all',
  전체: 'all',
  yulli: 'yulli',
  율리: 'yulli',
  율리차고지: 'yulli',
  bangeojin: 'bangeojin',
  방어진: 'bangeojin',
  방어진차고지: 'bangeojin',
  nongso: 'nongso',
  농소: 'nongso',
  농소차고지: 'nongso',
  deokha: 'deokha',
  덕하: 'deokha',
  덕하차고지: 'deokha',
  myeongchon: 'myeongchon',
  명촌: 'myeongchon',
  명촌차고지: 'myeongchon',
};

// 공공데이터포털 stat 코드
//   1 통신이상 / 2 충전대기 / 3 충전중 / 4 운영중지 / 5 점검중 / 9 상태미확인
const STATUS_META = {
  '1': { key: 'fault', label: '이상', name: '통신이상', group: 'issue' },
  '2': { key: 'available', label: '가능', name: '충전대기', group: 'free' },
  '3': { key: 'charging', label: '충전중', name: '충전중', group: 'busy' },
  '4': { key: 'stopped', label: '중지', name: '운영중지', group: 'issue' },
  '5': { key: 'maintenance', label: '점검', name: '점검중', group: 'issue' },
  '9': { key: 'unknown', label: '미확인', name: '상태미확인', group: 'issue' },
};
const UNKNOWN_STATUS = { key: 'unknown', label: '미확인', name: '상태미확인', group: 'issue' };

// chgerType 코드 → 커넥터 이름 (한국환경공단 OpenAPI 활용가이드 v1.25 코드표)
//   01 DC차데모 / 02 AC완속 / 03 DC차데모+AC3상 / 04 DC콤보 / 05 DC차데모+DC콤보
//   06 DC차데모+AC3상+DC콤보 / 07 AC3상 / 08 DC콤보(완속) / 09 NACS / 10 DC콤보+NACS
//   11 은 가이드 표에는 없지만 실제 응답(농소차고지 등)에 쓰이는 버스전용 충전기 타입
const CONNECTOR_TYPES = {
  '01': 'DC차데모',
  '02': 'AC완속',
  '03': 'DC차데모+AC3상',
  '04': 'DC콤보',
  '05': 'DC차데모+DC콤보',
  '06': 'DC차데모+AC3상+DC콤보',
  '07': 'AC3상',
  '08': 'DC콤보(완속)',
  '09': 'NACS',
  '10': 'DC콤보+NACS',
  '11': '버스전용',
};

// ---------------------------------------------------------------------------
// 데모(미리보기) 스냅샷 — DATA_GO_KR_KEY 가 없을 때 반환
//   요약 수치는 2026-12-29 15:12~15:21 energy.statnorth.kr 에서 확인된 실측값:
//     율리 6/21(통신이상 1, 미확인 2) · 방어진 6/10 · 농소 5/8 · 덕하 10/27(통신이상 6) · 명촌 25/49(미확인 4)
//   기기 번호별 상태는 같은 날 15:39~15:41 스탯노스 충전기 표를 바탕으로 위 요약 수치에 맞춘
//   "예시" 재구성이다. 실시간 데이터가 아니므로 UI 에 미리보기 배지를 반드시 표시한다.
//   형식: "번호 출력kW stat 상태변경시각(HHMM 또는 MMDDHHMM)"
// ---------------------------------------------------------------------------
const DEMO_RAW = {
  yulli: `
01 240 3 1541
02 240 3 1300
03 240 3 1351
04 240 2 1541
05 240 3 1535
06 240 3 1336
07 240 3 1541
08 240 2 1540
09 240 3 1536
10 240 3 1403
11 240 3 1533
12 240 3 1538
13 240 2 1443
14 240 1 0910
15 240 2 1433
16 240 9 12282238
17 240 9 12282238
18 240 3 1432
19 240 2 1538
20 240 2 1521
21 240 3 1351`,
  bangeojin: `
01 240 3 1518
02 240 3 1537
03 240 3 1458
04 240 2 1520
05 150 2 1445
06 150 3 1539
07 150 2 1345
08 150 2 1255
09 150 2 0608
10 150 2 1110`,
  nongso: `
01 240 2 1536
02 240 2 1521
03 240 3 1520
04 240 2 1457
05 240 2 1536
06 240 3 1530
07 240 3 1405
08 240 2 1440`,
  deokha: `
01 240 3 1539
02 240 3 1514
03 240 3 1517
04 240 2 1349
05 240 3 1433
06 240 2 1102
07 240 2 1433
08 240 2 1156
09 240 3 1520
10 240 2 1410
11 240 3 1444
12 240 2 1443
13 400 2 1533
14 400 3 1537
15 350 3 1452
16 240 3 1541
17 240 3 1440
18 240 2 1515
19 240 3 1539
20 240 1 0909
21 240 1 0929
22 240 1 0930
23 240 2 0909
24 240 1 0910
25 240 2 0931
26 240 1 1351
27 240 1 1351`,
  myeongchon: `
01 240 2 1407
02 240 3 1024
03 240 9 12282238
04 240 2 1241
05 240 2 1512
06 240 3 1433
07 240 3 1455
08 240 2 1333
09 240 2 1333
10 240 2 1442
11 240 2 1312
12 240 2 1316
13 240 3 1458
14 240 2 1238
15 240 3 1355
16 240 3 1405
17 240 2 1255
18 240 3 1539
19 240 2 1334
20 240 2 1536
21 240 3 1536
22 240 3 1329
23 240 3 1538
24 240 9 12282238
25 240 2 1444
26 120 2 0931
27 120 2 0913
28 120 2 1037
29 120 2 1447
30 120 2 0449
31 120 3 1135
32 120 9 12282238
33 120 9 12282238
34 120 3 1015
35 120 2 0902
36 120 3 1007
37 120 3 0842
38 120 3 0842
39 120 3 0955
40 120 2 0838
41 120 3 0840
42 120 2 0640
43 120 2 0527
44 120 3 0921
45 120 3 0934
46 120 2 0918
47 120 3 0948
48 120 2 1352
49 120 2 1052`,
};

const DEMO_DATE = '2026-12-29';
const DEMO_SNAPSHOT_AT = '2026-12-29T15:21:00+09:00';
const DEMO_NOTICE =
  '미리보기(데모) 데이터입니다. 2026-12-29 15:12~15:21 실제 확인한 영업소별 요약 수치에 맞춘 예시이며 실시간 상태가 아닙니다.';

// ---------------------------------------------------------------------------
// 상태 (서버 인스턴스 메모리)
// ---------------------------------------------------------------------------
let cacheTtlMs = readCacheTtlFromEnv();
let nowFn = () => Date.now();
const statusCache = new Map(); // depotId → { at, depot, via }

function readCacheTtlFromEnv() {
  const raw = Number(process.env.CACHE_TTL_SECONDS);
  const sec = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CACHE_TTL_SECONDS;
  return Math.min(Math.max(sec, 1), MAX_CACHE_TTL_SECONDS) * 1000;
}

class UpstreamError extends Error {
  constructor(code, httpStatus) {
    super(code);
    this.name = 'UpstreamError';
    this.code = code;
    this.httpStatus = httpStatus || 0;
  }
}

// ---------------------------------------------------------------------------
// 유틸
// ---------------------------------------------------------------------------
function pad2(v) {
  const s = String(v == null ? '' : v).trim();
  return /^\d+$/.test(s) ? s.padStart(2, '0') : s;
}

function toArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === '') return [];
  return [v];
}

function toPower(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 10) / 10;
}

function toIsoKst(raw) {
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length < 12) return null;
  const y = d.slice(0, 4);
  const mo = d.slice(4, 6);
  const da = d.slice(6, 8);
  const hh = d.slice(8, 10);
  const mi = d.slice(10, 12);
  const ss = d.slice(12, 14) || '00';
  if (mo === '00' || da === '00' || Number(hh) > 23 || Number(mi) > 59) return null;
  return `${y}-${mo}-${da}T${hh}:${mi}:${ss}+09:00`;
}

function decodeXml(s) {
  return String(s == null ? '' : s)
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .trim();
}

function normalizeText(s) {
  return String(s == null ? '' : s)
    .toUpperCase()
    .replace(/\(주\)|주식회사/g, '')
    .replace(/[\s()\[\]{}\-_/.,·]/g, '');
}

function clampText(v, max) {
  const s = String(v == null ? '' : v);
  return s.length > max ? s.slice(0, max) : s;
}

function sanitizeMessage(text, key) {
  let out = String(text == null ? '' : text);
  const secrets = new Set();
  if (key) {
    secrets.add(key);
    try {
      secrets.add(encodeURIComponent(key));
    } catch (_) {
      /* noop */
    }
  }
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/serviceKey\s*=\s*[^&\s"']+/gi, 'serviceKey=[REDACTED]');
  out = out.replace(/https?:\/\/[^\s"']+/gi, '[URL]');
  return out;
}

// ---------------------------------------------------------------------------
// API 응답 파싱 (JSON·XML 모두 지원)
// ---------------------------------------------------------------------------
function emptyParsed() {
  return { resultCode: '', resultMsg: '', items: [], totalCount: 0 };
}

function parseApiPayload(payload) {
  if (payload == null) return emptyParsed();

  if (typeof payload === 'object') {
    // 공공데이터포털 게이트웨이 오류(인증키 오류 등): { OpenAPI_ServiceResponse: { cmmMsgHeader: { returnReasonCode } } }
    const gwHeader =
      payload.OpenAPI_ServiceResponse && typeof payload.OpenAPI_ServiceResponse === 'object'
        ? payload.OpenAPI_ServiceResponse.cmmMsgHeader
        : null;
    if (gwHeader && typeof gwHeader === 'object') {
      return {
        resultCode: String(gwHeader.returnReasonCode != null ? gwHeader.returnReasonCode : '').trim(),
        resultMsg: String(
          gwHeader.returnAuthMsg != null ? gwHeader.returnAuthMsg : gwHeader.errMsg != null ? gwHeader.errMsg : ''
        ).trim(),
        items: [],
        totalCount: 0,
      };
    }
    const root = payload.response && typeof payload.response === 'object' ? payload.response : payload;
    const header = (root.header && typeof root.header === 'object' && root.header) || {};
    // data.go.kr 의 dataType=JSON 응답은 header/body 래퍼 없이 items·totalCount 만 평평하게 오거나(response 없이 최상위),
    // response 안에 body 없이 items·totalCount 만 오는 경우가 있다. 둘 다 본문으로 읽는다.
    const body =
      root.body && typeof root.body === 'object'
        ? root.body
        : root.items != null || root.totalCount != null
          ? root
          : {};
    const rawCode = header.resultCode != null ? header.resultCode : root.resultCode != null ? root.resultCode : '';
    const rawMsg = header.resultMsg != null ? header.resultMsg : root.resultMsg != null ? root.resultMsg : '';
    const resultCode = String(rawCode).trim();
    const resultMsg = String(rawMsg).trim();
    let rawItems = body.items;
    if (rawItems && typeof rawItems === 'object' && !Array.isArray(rawItems)) rawItems = rawItems.item;
    const items = toArray(rawItems).filter((it) => it && typeof it === 'object');
    const totalCount = Number(body.totalCount) || items.length;
    // 최상위가 곧 item 배열인 단순 JSON 형식도 허용
    if (!root.header && !root.body && Array.isArray(payload)) {
      return { resultCode: '00', resultMsg: '', items: payload, totalCount: payload.length };
    }
    return { resultCode, resultMsg, items, totalCount };
  }

  const xml = String(payload);
  const readTag = (tag) => {
    const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
    return m ? decodeXml(m[1]) : '';
  };
  const resultCode = readTag('resultCode') || readTag('returnReasonCode');
  const resultMsg = readTag('resultMsg') || readTag('returnAuthMsg');
  const totalCount = Number(readTag('totalCount')) || 0;
  const items = [];
  const blocks = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
  for (const block of blocks) {
    const inner = block.replace(/^<item>/, '').replace(/<\/item>$/, '');
    const obj = {};
    const re = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let m;
    while ((m = re.exec(inner)) !== null) {
      obj[m[1]] = decodeXml(m[2]);
    }
    if (Object.keys(obj).length) items.push(obj);
    // 중첩 태그가 없는 자기완결 항목(<item />)은 무시
  }
  return { resultCode, resultMsg, items, totalCount: totalCount || items.length };
}

// 충전기 출력(kW): getChargerInfo 는 output 대신 powerType 문자열(예: "급속(100kWh동시)")만 줄 수 있어 함께 읽는다.
function parsePowerKw(it) {
  const direct = toPower(it && it.output);
  if (direct != null) return direct;
  const text = String(it && it.powerType != null ? it.powerType : '');
  const m = text.match(/(\d+(?:\.\d+)?)\s*(?:kWh|kW)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
}

function normalizeCharger(it) {
  const rawId = it.chgerId != null ? String(it.chgerId).trim() : '';
  const stat = String(it.stat != null ? it.stat : '').trim();
  const meta = STATUS_META[stat] || UNKNOWN_STATUS;
  const powerKw = parsePowerKw(it);
  const ctRaw = String(it.chgerType != null ? it.chgerType : '').trim();
  const ct = /^\d+$/.test(ctRaw) ? ctRaw.padStart(2, '0') : ctRaw;
  return {
    no: pad2(rawId),
    chgerId: rawId,
    stat: STATUS_META[stat] ? stat : '9',
    status: meta.key,
    label: meta.label,
    statusName: meta.name,
    powerKw,
    powerLabel: powerKw != null ? `${powerKw}kW` : '출력 정보 없음',
    connectorType: ct,
    connector: CONNECTOR_TYPES[ct] || (ct ? `커넥터 ${ct}` : '커넥터 정보 없음'),
    statUpdatedAt: toIsoKst(it.statUpdDt),
  };
}

function chargerSort(a, b) {
  const na = Number(a.chgerId);
  const nb = Number(b.chgerId);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  if (Number.isFinite(na) && !Number.isFinite(nb)) return -1;
  if (!Number.isFinite(na) && Number.isFinite(nb)) return 1;
  return String(a.chgerId).localeCompare(String(b.chgerId));
}

function dedupeChargers(list) {
  const map = new Map();
  for (const c of list) {
    const key = c.chgerId || c.no;
    if (!key) continue;
    map.set(key, c);
  }
  return [...map.values()];
}

function buildDepot(depot, chargers, extra) {
  const sorted = dedupeChargers(chargers).sort(chargerSort);
  const counts = { available: 0, charging: 0, fault: 0, stopped: 0, maintenance: 0, unknown: 0 };
  let updatedAt = null;
  for (const c of sorted) {
    if (Object.prototype.hasOwnProperty.call(counts, c.status)) counts[c.status] += 1;
    else counts.unknown += 1;
    if (c.statUpdatedAt && (!updatedAt || c.statUpdatedAt > updatedAt)) updatedAt = c.statUpdatedAt;
  }
  const issue = counts.fault + counts.stopped + counts.maintenance + counts.unknown;
  const out = {
    id: depot.id,
    name: depot.name,
    short: depot.short,
    address: depot.address,
    statId: (extra && extra.statId) || depot.statId || null,
    maxKw: depot.maxKw,
    total: sorted.length,
    counts: Object.assign({}, counts, { issue }),
    summary: {
      available: counts.available,
      charging: counts.charging,
      issue,
      total: sorted.length,
    },
    updatedAt: updatedAt || (extra && extra.snapshotAt) || null,
    chargers: sorted,
  };
  if (extra) {
    for (const k of Object.keys(extra)) {
      if (k === 'statId') continue;
      if (out[k] === undefined) out[k] = extra[k];
    }
  }
  return out;
}

function demoTimeToIso(token) {
  const t = String(token || '').trim();
  if (/^\d{8}$/.test(t)) {
    const mo = t.slice(0, 2);
    const da = t.slice(2, 4);
    const hh = t.slice(4, 6);
    const mi = t.slice(6, 8);
    return `2026-${mo}-${da}T${hh}:${mi}:00+09:00`;
  }
  if (/^\d{4}$/.test(t)) {
    return `${DEMO_DATE}T${t.slice(0, 2)}:${t.slice(2, 4)}:00+09:00`;
  }
  return null;
}

function buildDemoDepot(depot) {
  const raw = DEMO_RAW[depot.id] || '';
  const chargers = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      const [no, power, stat, time] = parts;
      const meta = STATUS_META[stat] || UNKNOWN_STATUS;
      const powerKw = toPower(power);
      return {
        no: pad2(no),
        chgerId: String(no),
        stat: STATUS_META[stat] ? stat : '9',
        status: meta.key,
        label: meta.label,
        statusName: meta.name,
        powerKw,
        powerLabel: powerKw != null ? `${powerKw}kW` : '출력 정보 없음',
        connectorType: depot.connectorType,
        connector: CONNECTOR_TYPES[depot.connectorType] || 'DC콤보',
        statUpdatedAt: demoTimeToIso(time),
      };
    });
  return buildDepot(depot, chargers, {
    statId: depot.statId,
    statIdVia: 'demo',
    cached: false,
    demo: true,
    snapshotAt: DEMO_SNAPSHOT_AT,
  });
}

// ---------------------------------------------------------------------------
// 업스트림 호출 (인증키는 이 함수 밖으로 절대 나가지 않는다)
// ---------------------------------------------------------------------------
function encodeServiceKey(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  // 이미 URL 인코딩된 키(%2B, %2F, %3D …)는 그대로 사용, Decoding 키는 인코딩해서 사용
  if (/%[0-9A-Fa-f]{2}/.test(k)) return k;
  return encodeURIComponent(k);
}

function buildServiceUrl(path, params, key) {
  const encodedKey = encodeServiceKey(key);
  const qs = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  return `${API_BASE}/${path}?serviceKey=${encodedKey}${qs ? '&' + qs : ''}`;
}

function safeResultCode(code) {
  return String(code == null ? '' : code).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 12);
}

function extractResultCode(payload) {
  if (payload == null) return '';
  if (typeof payload === 'object') {
    const gw = payload.OpenAPI_ServiceResponse && payload.OpenAPI_ServiceResponse.cmmMsgHeader;
    if (gw && gw.returnReasonCode != null) return safeResultCode(gw.returnReasonCode);
    const root = payload.response && typeof payload.response === 'object' ? payload.response : payload;
    if (root.header && root.header.resultCode != null) return safeResultCode(root.header.resultCode);
    return '';
  }
  const xml = String(payload);
  const m = xml.match(/<resultCode>([\s\S]*?)<\/resultCode>/) || xml.match(/<returnReasonCode>([\s\S]*?)<\/returnReasonCode>/);
  return m ? safeResultCode(decodeXml(m[1])) : '';
}

async function fetchApi(path, params, key) {
  const url = buildServiceUrl(path, params, key);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let resp = null;
  let text = '';
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json, application/xml;q=0.9, */*;q=0.5' },
      signal: controller.signal,
    });
    // 본문을 다 읽을 때까지 같은 타이머로 제한한다(헤더만 먼저 오고 본문이 늘어지는 경우 방지)
    text = await resp.text();
  } catch (_err) {
    throw new UpstreamError(resp ? 'UPSTREAM_READ' : 'UPSTREAM_NETWORK', resp ? resp.status || 0 : 0);
  } finally {
    clearTimeout(timer);
  }

  const trimmed = String(text || '').trim();
  let payload = trimmed;
  let brokenJson = false;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      payload = JSON.parse(trimmed);
    } catch (_err) {
      brokenJson = true;
    }
  }

  if (!resp || !resp.ok) {
    // 게이트웨이는 인증키 오류(30)·활용신청 누락 등을 HTTP 403 + 오류 본문으로도 돌려준다.
    const errCode = brokenJson ? '' : extractResultCode(payload);
    throw new UpstreamError(errCode ? `UPSTREAM_RESULT_${errCode}` : 'UPSTREAM_HTTP', resp ? resp.status || 0 : 0);
  }
  if (brokenJson) throw new UpstreamError('UPSTREAM_FORMAT', 0);

  const parsed = parseApiPayload(payload);
  const code = safeResultCode(parsed.resultCode);
  if (code && !['00', '0', '0000'].includes(code)) {
    throw new UpstreamError(`UPSTREAM_RESULT_${code}`, 0);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 충전소 이름·주소 매칭 (기본 statId 로 충전기를 못 찾았을 때 스냅샷 안에서 자동 탐색)
// ---------------------------------------------------------------------------
function scoreStation(item, depot) {
  const name = normalizeText(item.statNm);
  const addr = normalizeText(item.addr);
  let score = 0;
  for (const n of depot.match.names) {
    if (name.includes(normalizeText(n))) score += 10;
  }
  for (const a of depot.match.addr) {
    if (addr.includes(normalizeText(a))) score += 12;
  }
  // 이름 또는 주소가 하나라도 맞은 경우에만 '차고지' 가산(이름만 우연히 '차고지'인 남의 충전소를 고르지 않도록)
  if (score > 0 && name.includes('차고지')) score += 1;
  return score;
}

function pickStation(items, depot) {
  const best = new Map();
  for (const it of items) {
    const statId = String(it && it.statId != null ? it.statId : '').trim();
    if (!statId) continue;
    const score = scoreStation(it, depot);
    if (score <= 0) continue;
    const prev = best.get(statId);
    if (!prev || score > prev.score) {
      best.set(statId, {
        statId,
        statNm: clampText(it.statNm || '', 80),
        addr: clampText(it.addr || '', 120),
        score,
      });
    }
  }
  const sorted = [...best.values()].sort((a, b) => b.score - a.score || a.statId.localeCompare(b.statId));
  return sorted[0] || null;
}

function envStatId(depot) {
  const k = `STATID_${depot.id.toUpperCase()}`;
  const v = process.env[k];
  return v && String(v).trim() ? String(v).trim() : '';
}

// ---------------------------------------------------------------------------
// 업스트림 스냅샷: getChargerInfo(zcode=31 울산, numOfRows=9999)
//   - getChargerInfo 요청변수는 pageNo·numOfRows·zcode 뿐이라, 울산 전체를 한 번(보통 1페이지) 받아
//     서버에서 5개 영업소 statId 로 거른다. 응답 항목의 statId 가 우리 영업소가 아니면 절대 섞지 않는다.
//   - getChargerInfo 항목에는 충전기 상태(stat)·상태갱신일시(statUpdDt)·충전기타입·용량까지 들어 있다.
// ---------------------------------------------------------------------------
async function fetchUlsanSnapshot(key) {
  const pageParams = (pageNo) => ({
    pageNo,
    numOfRows: INFO_PAGE_SIZE,
    zcode: ULSAN_ZCODE,
    dataType: 'JSON',
  });
  const first = await fetchApi(API_PATH_INFO, pageParams(1), key);
  let items = first.items.slice();
  const total = Math.max(Number(first.totalCount) || 0, items.length);
  const pageCount = Math.min(INFO_MAX_PAGES, Math.max(1, Math.ceil(total / INFO_PAGE_SIZE)));
  let pages = 1;
  if (pageCount > 1) {
    const pending = [];
    for (let p = 2; p <= pageCount; p++) pending.push(fetchApi(API_PATH_INFO, pageParams(p), key));
    const rest = await Promise.all(pending);
    for (const r of rest) items = items.concat(r.items);
    pages = pageCount;
  }
  return { items, totalCount: total, pages };
}

function groupByStatId(items) {
  const map = new Map();
  for (const it of items) {
    const sid = String(it && it.statId != null ? it.statId : '').trim();
    if (!sid) continue;
    if (!map.has(sid)) map.set(sid, []);
    map.get(sid).push(it);
  }
  return map;
}

function buildDepotFromList(depot, list, statId, via, nowMs) {
  const chargers = dedupeChargers(toArray(list).map(normalizeCharger)).sort(chargerSort);
  return buildDepot(depot, chargers, {
    statId,
    statIdVia: via,
    cached: false,
    cacheAgeSeconds: 0,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'getChargerInfo',
  });
}

/**
 * 울산 스냅샷을 한 번 받아 5개 영업소를 모두 만든다.
 * 반환: { depots: { [depotId]: { depot } | { error: UpstreamError } }, diagnostics }
 */
async function buildAllDepotsFromSnapshot(key, nowMs) {
  const snap = await fetchUlsanSnapshot(key);
  const items = snap.items;
  const byStat = groupByStatId(items);
  const forceDiscover = String(process.env.AUTO_DISCOVER_STATID || '') === '1';
  const out = {};
  const statIdHit = {};

  for (const depot of DEPOTS) {
    const override = envStatId(depot);
    const configStatId = override || depot.statId || '';
    let statId = '';
    let via = '';
    let list = [];

    const tryConfig = () => {
      if (!configStatId) return false;
      const found = byStat.get(configStatId);
      if (found && found.length) {
        statId = configStatId;
        via = override ? 'env' : 'config';
        list = found;
        return true;
      }
      return false;
    };
    const tryMatch = () => {
      const found = pickStation(items, depot);
      if (found && byStat.has(found.statId) && byStat.get(found.statId).length) {
        statId = found.statId;
        via = 'discovered';
        list = byStat.get(found.statId);
        return true;
      }
      return false;
    };

    const ok = forceDiscover ? tryMatch() || tryConfig() : tryConfig() || tryMatch();
    statIdHit[depot.id] = !!byStat.get(configStatId);
    if (!ok) {
      out[depot.id] = { error: new UpstreamError('STATION_NOT_FOUND', 0) };
      continue;
    }
    out[depot.id] = { depot: buildDepotFromList(depot, list, statId, via, nowMs) };
  }

  // 공개 데이터 요약만 담는다(이름·주소·statId — 개인정보 없음). 전 영업소 실패 시 원인 파악용.
  const sampleStations = [];
  for (const [sid, list] of byStat) {
    if (sampleStations.length >= 5) break;
    const firstItem = list[0] || {};
    sampleStations.push({
      statId: sid,
      statNm: clampText(firstItem.statNm || '', 40),
      addr: clampText(firstItem.addr || '', 50),
      chargers: list.length,
    });
  }
  const diagnostics = {
    totalCount: snap.totalCount,
    itemsFetched: items.length,
    pages: snap.pages,
    distinctStations: byStat.size,
    statIdHit,
    sampleStations,
  };
  return { depots: out, diagnostics };
}

// ---------------------------------------------------------------------------
// 영업소별 서버 메모리 캐시 (기본 5분)
// ---------------------------------------------------------------------------
function readDepotCache(depot, nowMs) {
  const hit = statusCache.get(`status:${depot.id}`);
  if (!hit || nowMs - hit.at >= cacheTtlMs) return null;
  const cloned = structuredClone(hit.depot);
  cloned.cached = true;
  cloned.cacheAgeSeconds = Math.max(0, Math.round((nowMs - hit.at) / 1000));
  cloned.statIdVia = hit.via;
  return cloned;
}

// 실시간 조회 전체가 LIVE_BUDGET_MS 를 넘기면 Vercel 504 대신 JSON 오류로 응답하기 위한 안전장치
function withBudget(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamError('UPSTREAM_TIMEOUT', 0)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------
// 요청 처리
// ---------------------------------------------------------------------------
function resolveDepotParam(raw) {
  if (raw == null || String(raw).trim() === '') return { type: 'all' };
  const decoded = (() => {
    try {
      return decodeURIComponent(String(raw));
    } catch (_e) {
      return String(raw);
    }
  })()
    .trim()
    .toLowerCase();
  const mapped = DEPOT_ALIASES[decoded] || DEPOT_ALIASES[String(raw).trim()];
  if (!mapped) return { type: 'invalid' };
  if (mapped === 'all') return { type: 'all' };
  return { type: 'one', depotId: mapped };
}

function setCommonHeaders(res, status) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=240');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res, status, body, headOnly) {
  setCommonHeaders(res, status);
  const text = JSON.stringify(body);
  res.end(headOnly ? undefined : text);
}

async function handler(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendJson(res, 405, {
      ok: false,
      mode: 'error',
      error: { code: 'METHOD_NOT_ALLOWED', message: 'GET 요청만 지원합니다.' },
    });
    return;
  }

  let url;
  try {
    url = new URL((req && req.url) || '/api/status', 'http://localhost');
  } catch (_e) {
    url = new URL('http://localhost/api/status');
  }

  const depotParam = resolveDepotParam(url.searchParams.get('depot'));
  if (depotParam.type === 'invalid') {
    sendJson(res, 400, {
      ok: false,
      mode: 'error',
      error: {
        code: 'INVALID_DEPOT',
        message: '영업소를 찾을 수 없습니다. depot=all|yulli|bangeojin|nongso|deokha|myeongchon 중 하나를 사용하세요.',
      },
    });
    return;
  }

  const nowMs = nowFn();
  const generatedAt = new Date(nowMs).toISOString();
  const key = String(process.env.DATA_GO_KR_KEY || '').trim();
  const targets =
    depotParam.type === 'one' ? DEPOTS.filter((d) => d.id === depotParam.depotId) : DEPOTS;

  const headOnly = method === 'HEAD';

  // ── 데모 모드: 인증키 없음 ──────────────────────────────────────────────
  if (!key) {
    const depotsOut = {};
    for (const d of targets) depotsOut[d.id] = buildDemoDepot(d);
    const body = {
      ok: true,
      mode: 'demo',
      title: TITLE,
      generatedAt,
      source: SOURCE,
      cacheTtlSeconds: Math.round(cacheTtlMs / 1000),
      demoNotice: DEMO_NOTICE,
      snapshotAt: DEMO_SNAPSHOT_AT,
    };
    if (depotParam.type === 'one') body.depot = depotsOut[targets[0].id];
    else body.depots = depotsOut;
    sendJson(res, 200, body, headOnly);
    return;
  }

  // ── 실시간 모드 ─────────────────────────────────────────────────────────
  const depotsOut = {};
  const failedIds = [];

  // 1) 서버 메모리 캐시(5분) 적중분을 먼저 확보
  const cachedDepots = {};
  const missing = [];
  for (const d of targets) {
    const hit = readDepotCache(d, nowMs);
    if (hit) cachedDepots[d.id] = hit;
    else missing.push(d);
  }

  // 2) 캐시에 없는 영업소가 있으면 울산 스냅샷을 한 번만 받아 5개 영업소를 동시에 분류한다.
  let snapshotBuilt = null;
  let snapshotDiagnostics = null;
  let snapshotError = null;
  if (missing.length) {
    try {
      const snap = await withBudget(buildAllDepotsFromSnapshot(key, nowMs), LIVE_BUDGET_MS);
      snapshotBuilt = snap.depots;
      snapshotDiagnostics = snap.diagnostics;
      for (const d of DEPOTS) {
        const r = snapshotBuilt[d.id];
        if (r && r.depot) statusCache.set(`status:${d.id}`, { at: nowMs, depot: r.depot, via: r.depot.statIdVia });
      }
    } catch (err) {
      snapshotError = err instanceof UpstreamError ? err : new UpstreamError('UPSTREAM_ERROR', 0);
    }
  }

  for (const d of targets) {
    if (cachedDepots[d.id]) {
      depotsOut[d.id] = cachedDepots[d.id];
      continue;
    }
    const built = snapshotBuilt && snapshotBuilt[d.id];
    if (built && built.depot) {
      depotsOut[d.id] = built.depot;
      continue;
    }
    const err = (built && built.error) || snapshotError || new UpstreamError('UPSTREAM_ERROR', 0);
    failedIds.push(d.id);
    depotsOut[d.id] = Object.assign(
      {
        id: d.id,
        name: d.name,
        short: d.short,
        address: d.address,
        statId: envStatId(d) || d.statId || null,
        maxKw: d.maxKw,
        total: 0,
        counts: { available: 0, charging: 0, fault: 0, stopped: 0, maintenance: 0, unknown: 0, issue: 0 },
        summary: { available: 0, charging: 0, issue: 0, total: 0 },
        updatedAt: null,
        chargers: [],
        cached: false,
      },
      {
        error: 'FETCH_FAILED',
        errorCode: err instanceof UpstreamError ? err.code : 'INTERNAL',
        message: '공공데이터포털에서 이 영업소 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.',
      }
    );
  }

  const allFailed = targets.length > 0 && failedIds.length === targets.length;
  if (allFailed) {
    const firstCode = depotsOut[failedIds[0]].errorCode || 'UPSTREAM_ERROR';
    sendJson(
      res,
      502,
      {
        ok: false,
        mode: 'live',
        title: TITLE,
        generatedAt,
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          detail: sanitizeMessage(firstCode, key).slice(0, 40),
          message: '공공데이터포털 응답을 받지 못했습니다. 잠시 후 새로고침해 주세요.',
        },
        depots: depotsOut,
        diagnostics: snapshotDiagnostics || (snapshotError ? { error: snapshotError.code } : null),
      },
      headOnly
    );
    return;
  }

  const body = {
    ok: true,
    mode: 'live',
    title: TITLE,
    generatedAt,
    source: SOURCE,
    cacheTtlSeconds: Math.round(cacheTtlMs / 1000),
    demoNotice: null,
  };
  if (failedIds.length) body.partialFailure = failedIds;
  if (depotParam.type === 'one') body.depot = depotsOut[targets[0].id];
  else body.depots = depotsOut;
  sendJson(res, 200, body, headOnly);
}

// ---------------------------------------------------------------------------
// 내부 테스트용 노출 (Vercel 동작에는 영향 없음)
// ---------------------------------------------------------------------------
handler._internal = {
  TITLE,
  DEPOTS,
  DEMO_RAW,
  DEMO_NOTICE,
  DEMO_SNAPSHOT_AT,
  STATUS_META,
  CONNECTOR_TYPES,
  UPSTREAM_TIMEOUT_MS,
  LIVE_BUDGET_MS,
  INFO_PAGE_SIZE,
  statusCache,
  parseApiPayload,
  parseChargerInfo: parseApiPayload,
  normalizeCharger,
  parsePowerKw,
  buildDepot,
  buildDemoDepot,
  pickStation,
  fetchUlsanSnapshot,
  buildAllDepotsFromSnapshot,
  readDepotCache,
  buildServiceUrl,
  encodeServiceKey,
  extractResultCode,
  sanitizeMessage,
  resolveDepotParam,
  now: () => nowFn(),
  setNow: (fn) => {
    nowFn = typeof fn === 'function' ? fn : () => Date.now();
  },
  setCacheTtlMs: (ms) => {
    cacheTtlMs = Math.max(1, Number(ms) || DEFAULT_CACHE_TTL_SECONDS * 1000);
  },
  resetCache: () => {
    statusCache.clear();
  },
  getCacheTtlMs: () => cacheTtlMs,
};

module.exports = handler;
module.exports.default = handler;
