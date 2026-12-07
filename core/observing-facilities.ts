// Small offline fallback catalogue. Coordinates identify facilities, NOT a
// surveyed parking entrance. Always navigate by facility name/address.
// Parking information is a published facility amenity, not live availability.
// Operator links require a fresh check before travel. Coordinates and nighttime
// access have not been surveyed. This is not a complete national inventory.
export const observingFacilities = [
  { name: '중미산천문대', lat: 37.58173, lng: 127.45941, address: '경기도 양평군 옥천면 중미산로 1268', parking: '시설 주차장', url: 'https://www.astrocafe.co.kr/', source: 'https://m.tripinfo.co.kr/info.html?content_id=127961&content_type_id=12', note: '예약 이용 시설입니다. 예약·주차·운영시간을 확인하세요.' },
  { name: '조경철천문대', lat: 38.11859, lng: 127.43386, address: '강원특별자치도 화천군 사내면 천문대길 431', parking: '시설 주차장', url: 'https://www.apollostar.kr/', source: 'https://korean.visitkorea.or.kr/detail/rem_detail.do?cotid=234b24ca-0b99-4a12-b3bc-80b6a0e1c427', note: '산길 진입·기상에 따른 출입 제한과 운영시간을 확인하세요.' },
  { name: '칠갑산천문대 스타파크', lat: 36.43408, lng: 126.88972, address: '충청남도 청양군 정산면 한티고개길 178-46', parking: '시설 안내 주차장', url: 'https://www.cheongyang.go.kr/star.do', source: 'https://tour.chungnam.go.kr/prog/trsrcn/kor/sub02_01_02/view.do?trsrcnNo=133', note: '주차 후 도보 이동이 필요합니다. 예약·야간 출입을 확인하세요.' },
  { name: '충주고구려천문과학관', lat: 37.040354, lng: 127.848417, address: '충청북도 충주시 중앙탑면 묘곡내동길 100', parking: '시설 주차장', url: 'https://www.gogostar.kr/', source: 'https://www.koreatriptips.com/cultural-facilities/1689699.html', note: '예약·휴관일·주차장 야간 이용을 확인하세요.' },
  { name: '보현산천문과학관', lat: 36.14029, lng: 128.99668, address: '경상북도 영천시 화북면 별빛로 681-32', parking: '시설 주차장', url: 'https://www.yc.go.kr/starsm/main.do', source: 'https://www.yc.go.kr/starsm/contents.do?mId=1207000000', note: '산 정상의 연구용 천문대와 다른 시설입니다. 예약·운영시간을 확인하세요.' },
  { name: '별마로천문대', lat: 37.19339, lng: 128.49548, address: '강원특별자치도 영월군 영월읍 천문대길 397', parking: '시설 주차장', url: 'https://www.yao.or.kr/', source: 'https://korean.visitkorea.or.kr/detail/rem_detail.do?cotid=234b24ca-0b99-4a12-b3bc-80b6a0e1c427', note: '사전 예약·차량 진입 공지를 확인하세요.' },
  { name: '좌구산천문대', lat: 36.7075, lng: 127.65056, address: '충청북도 증평군 증평읍 솟점말길 187', parking: '천문대 주차장', url: 'https://new.jp.go.kr/star/sub02_04.do', source: 'https://council.jp.go.kr/CLRecords/Files/FileAppendix/a4/A002228.pdf', note: '율리 마을을 경유하세요. 미원 방면은 비포장도로입니다. 예약·운영시간 확인이 필요합니다.' },
  { name: '고흥우주천문과학관', lat: 34.55263, lng: 127.12505, address: '전라남도 고흥군 도양읍 장기산선암길 353', parking: '시설 주차장', url: 'https://star.goheung.go.kr/', source: 'https://www.koreatriptips.com/cultural-facilities/2379568.html', note: '운영시간·휴관일과 야간 주차장 출입을 확인하세요.' },
  { name: '제주별빛누리공원', lat: 33.44458, lng: 126.54925, address: '제주특별자치도 제주시 선돌목동길 60', parking: '시설 주차장', url: 'https://www.jejusi.go.kr/star/main.do', source: 'https://www.tripinfo.co.kr/info.html?content_id=745313&content_type_id=12&device=pc&navi=shop_rank-all', note: '천문 체험 시설 후보입니다. 주변 광공해·운영시간을 확인하세요.' },
] as const
