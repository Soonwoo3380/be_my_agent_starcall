// Small, source-backed seed catalogue, not a national inventory or a surveyed
// observing-site database. OSM area coordinates are bounding-box centres.
// Observation and driving destinations have independent roles; they coincide
// where the published viewing location is the parking area itself.
type MappedPoint = { lat: number; lng: number; osmUrl: string }
type NaturalObservingSpot = {
  id: string; name: string; kind: string; address: string
  observation: MappedPoint
  parking: MappedPoint & { name: string; fee: string | null }
  sources: { label: string; url: string }[]
  accessNote: string
  checkedAt: string
}
const jejuNightGuide = 'https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013886'

export const observingNaturalSpots: readonly NaturalObservingSpot[] = [
  {
    id: 'yukbaek-parking-view', name: '육백마지기 주차장 주변', kind: '고원·주차장 주변',
    address: '강원특별자치도 평창군 미탄면 청옥산길 일대',
    observation: { lat: 37.40868985, lng: 128.51041005, osmUrl: 'https://www.openstreetmap.org/way/1530261287' },
    parking: { lat: 37.40868985, lng: 128.51041005, name: '육백마지기 상부 지도 등록 주차장', fee: null, osmUrl: 'https://www.openstreetmap.org/way/1530261287' },
    sources: [{ label: '평창군 관광 안내', url: 'https://tour.pc.go.kr/Home/H20000/H20100/H20101/html' }],
    accessNote: '공식 안내의 주차장 주변 조망을 후보로 삼았습니다. 청옥산 정상 등산로는 추천 범위에 포함하지 않습니다. 비포장 산길·강풍·결빙·공사 통제와 야간 주차 가능 여부를 확인하세요. 취사는 금지됩니다.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'anbandegi-meonge', name: '안반데기 멍에전망대', kind: '고원·전망 지점',
    address: '강원특별자치도 강릉시 왕산면 대기리 안반데기 일대',
    observation: { lat: 37.6261687, lng: 128.7415006, osmUrl: 'https://www.openstreetmap.org/node/6217712287' },
    parking: { lat: 37.6263342, lng: 128.7394184, name: '멍에전망대 인근 지도 등록 주차장', fee: null, osmUrl: 'https://www.openstreetmap.org/way/1216705858' },
    sources: [{ label: '강릉시 전망대 안내', url: 'https://www.gn.go.kr/governor/selectBbsNttView.do?bbsNo=51&key=798&nttNo=65157' }],
    accessNote: '지도 등록 전망대와 인근 주차장입니다. 주차장 야간 개방 및 전망대 연결 보행로는 방문 전 확인하세요. 농경지와 작업로에 들어가지 말고 주민 생활·농작업을 방해하지 마세요. 산길 결빙·강풍에 따른 통제가 있을 수 있습니다.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'hwangmae-upper-parking', name: '황매산 정상주차장 주변', kind: '산·주차장 주변',
    address: '경상남도 합천군 가회면 황매산공원길 331 일대',
    observation: { lat: 35.4816774, lng: 127.98245545, osmUrl: 'https://www.openstreetmap.org/way/1216965800' },
    parking: { lat: 35.4816774, lng: 127.98245545, name: '황매산 정상주차장 지도 등록 구역', fee: '주차요금 확인 필요', osmUrl: 'https://www.openstreetmap.org/way/1216965800' },
    sources: [
      { label: '한국관광공사 주차·보행 안내', url: 'https://access.visitkorea.or.kr/opentour/detail.do?cotId=91c5c6c1-3fbd-48a8-ae6e-12c5d942b392' },
      { label: '합천군 관광 안내', url: 'https://www.hc.go.kr/_res/portal/data/pdf/h09773/2026_18.pdf' },
    ],
    accessNote: '차량으로 접근하는 상부 주차장 주변 후보입니다. 황매봉 정상이나 먼 능선으로 안내하지 않습니다. 주차요금·야간 개방·행사와 산불·결빙 통제를 확인하세요. 캠핑장 구역은 별도 예약·이용 규칙을 따르세요.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'hakampo-beach', name: '학암포해수욕장', kind: '해변',
    address: '충청남도 태안군 원북면 옥파로 1163-27 일대',
    observation: { lat: 36.8976822, lng: 126.2032279, osmUrl: 'https://www.openstreetmap.org/way/99981959' },
    parking: { lat: 36.8998285, lng: 126.205968, name: '학암포 해변 인근 지도 등록 주차장', fee: null, osmUrl: 'https://www.openstreetmap.org/way/1347898353' },
    sources: [{ label: '충청남도 관광 안내', url: 'https://tour.chungnam.go.kr/prog/trsrcn/kor/sub02_01_01/view.do?trsrcnNo=1217' }],
    accessNote: '공식 관광 안내에 상시 개방·주차 시설이 기재된 해변입니다. 관측 좌표는 해변 영역의 대표 위치이며 실제 관측은 육지 쪽 안전한 구역에서 하세요. 조석·풍랑·현장 통제와 주차장 야간 이용을 확인하세요. 갯벌·방파제는 추천 범위가 아닙니다.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'jeju-1100-plaza', name: '1100고지 백록상 주변', kind: '고지·광장 주변',
    address: '제주특별자치도 서귀포시 1100로 1555 일대',
    observation: { lat: 33.3579957, lng: 126.4627876, osmUrl: 'https://www.openstreetmap.org/node/3787314623' },
    parking: { lat: 33.3576599, lng: 126.4627452, name: '1100고지 지도 등록 주차장', fee: null, osmUrl: 'https://www.openstreetmap.org/way/248050213' },
    sources: [{ label: '제주관광공사 별 관측·주차 안내', url: jejuNightGuide }],
    accessNote: '휴게소 주변 광장 후보이며 1100고지 습지 내부나 한라산 등산로로 안내하지 않습니다. 도로를 건널 때 주의하고 겨울 도로·결빙 통제와 야간 주차를 확인하세요. 차량 불빛이 다른 관측을 방해하지 않도록 하세요.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'gerin-viewpoint', name: '거린사슴전망대', kind: '전망 지점',
    address: '제주특별자치도 서귀포시 1100로 791 일대',
    observation: { lat: 33.3073805, lng: 126.4545616, osmUrl: 'https://www.openstreetmap.org/node/3785584607' },
    parking: { lat: 33.30739065, lng: 126.4544826, name: '거린사슴전망대 주차장', fee: '지도상 무료 표기', osmUrl: 'https://www.openstreetmap.org/way/375163861' },
    sources: [{ label: '제주관광공사 별 관측·주차 안내', url: jejuNightGuide }],
    accessNote: '도로 옆 전망대 후보입니다. 거린사슴오름 정상으로 안내하지 않습니다. 서귀포 시내 불빛의 영향을 받을 수 있으며 밤하늘 조건은 현재 점수로 평가합니다. 야간 출입과 주차·강풍·결빙 통제를 확인하세요.',
    checkedAt: '2026-10-09',
  },
  {
    id: 'geumneung-beach', name: '금능해변 야영장 주변', kind: '해변·야영장 주변',
    address: '제주특별자치도 제주시 한림읍 금능리 해변 일대',
    observation: { lat: 33.3918426, lng: 126.2383923, osmUrl: 'https://www.openstreetmap.org/node/3785865174' },
    parking: { lat: 33.39106855, lng: 126.2374934, name: '금능 해변 지도 등록 주차장', fee: null, osmUrl: 'https://www.openstreetmap.org/way/370453530' },
    sources: [{ label: '제주관광공사 해변·주차 연결 안내', url: 'https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013599' }],
    accessNote: '해변과 주차장 연결이 공식 안내에 소개된 곳입니다. 인근 상업 조명·어선 불빛의 영향을 받을 수 있습니다. 야간 이용·야영장 규칙·풍랑·조석을 확인하세요. 예약 구역·갯벌이나 방파제로 안내하지 않습니다.',
    checkedAt: '2026-10-09',
  },
]
