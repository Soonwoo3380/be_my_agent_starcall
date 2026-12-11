# 관측 후보 지도 자료

`south-korea-osm.json.gz`에는 전국 OSM 추출본에서 선별한 노드 25,797개와 웨이 58,111개가 있습니다. 저작자는 **© OpenStreetMap contributors**입니다. Geofabrik이 배포한 원본에서 이름·시설·차량 접근 태그와 대표 좌표만 추출했습니다. 관계 객체와 작성자 메타데이터는 포함하지 않습니다. [원본과 이용 조건](https://download.geofabrik.de/asia/south-korea.html) · [OSM 저작자 표시](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)

| 항목 | 값 |
|---|---|
| 원본 | [south-korea-261201.osm.pbf](https://download.geofabrik.de/asia/south-korea-261201.osm.pbf) |
| 원본 OSM 기준 시각 | 2026-12-02 05:58:13 KST |
| 원본 MD5 | `b23bc2ac06625e859820c5b1f757c39d` |
| 추출본 SHA-256 | `2ff593cfb06893e5e888ed11747dbb56c17a7e80cfde0968deda84efa0b7bbc3` |

기존 별부름 알고리즘의 장소 분류, 접근 제한 표기 제외, 주차장 500m 연결을 적용합니다. 웨이 좌표는 외접 사각형 중심입니다. 운영 시간·야간 출입·현장 접근 상태는 이 자료만으로 확인할 수 없습니다. 공개 Overpass 운영자 두 곳을 실제 시험했으나 이 실행 환경에서 응답을 확보하지 못해 기준일이 명확한 스냅샷으로 변경했습니다.

## 격자 경계와 주변 숙박

- `south-korea-land.json`은 [Natural Earth 1:10m Admin 0 Countries v5.1.2](https://github.com/nvkelso/natural-earth-vector/blob/v5.1.2/geojson/ne_10m_admin_0_countries.geojson)의 대한민국 `ADM0_A3=KOR` 멀티폴리곤입니다. SHA-256은 `e1701f14bbb90aa5f8e7d184af948c008924c92c6f6eec66cfaed4dd55204b5d`입니다. 일반화된 경계로 물 위나 국외의 대다수 격자를 제외합니다. 소규모 섬, 해안선과 개별 필지의 정확도는 제한됩니다. [Natural Earth 이용 조건](https://www.naturalearthdata.com/about/terms-of-use/)
- `south-korea-lodging.json.gz`는 위와 동일한 Geofabrik 원본과 기준일에서 숙박 태그 13,913개를 추출한 별도 파일입니다. SHA-256은 `db85584782eccf9b71c362c18eb6711d2c7de110d00bea0b3580efbc2df1d23d`입니다. 저작자는 **© OpenStreetMap contributors**이며 ODbL 1.0을 따릅니다. 숙박 조회를 켠 경우에만 읽습니다. [OSM 저작자와 라이선스](https://www.openstreetmap.org/copyright)

같은 PBF로 숙박 자료를 다시 만들 때 아래 재생성 명령에 `--lodging-only`를 추가하고 출력 파일명을 `data/south-korea-lodging.json.gz`로 지정합니다. 주차 조회는 기존 OSM 스냅샷을 그대로 사용합니다.

## 재생성

Python 3.13과 `osmium==4.3.1`을 준비합니다. Geofabrik에서 PBF와 같은 이름의 `.md5` 파일을 받습니다. 아래 스크립트는 원본 체크섬과 복제 시각을 먼저 확인합니다.

```sh
python3.13 scripts/extract-osm.py /path/to/south-korea-261201.osm.pbf \
  data/south-korea-osm.json.gz \
  --source-url https://download.geofabrik.de/asia/south-korea-261201.osm.pbf \
  --md5 b23bc2ac06625e859820c5b1f757c39d
```

## PHASE 01-A 직접 조명 등록부

`light-inventory.json.gz`에는 출처별 고유 좌표가 들어 있습니다. 대구공공시설관리공단 가로등 74,257곳, 대구광역시 보안등 32,662곳, © OpenStreetMap contributors의 전국 가로등 노드 19,808곳입니다. 기관 간 중복 여부는 미확인입니다. CSV는 위도·경도, SHP는 PRJ에 명시된 EPSG:5187에서 EPSG:4326으로 변환했습니다. 두 대구 자료의 이용허락범위는 제한 없음입니다. OSM 부분은 ODbL 1.0입니다. 대구 보안등 ZIP 내부 파일은 2019년, D-데이터허브 등록은 2020년입니다. 날짜와 자료 해시 및 현장 한계는 [검증 보고서](../reports/PHASE-01-A.md)에 있습니다. [공단 가로등](https://www.data.go.kr/data/15120529/fileData.do) · [대구 보안등](https://www.data.go.kr/data/15094995/fileData.do) · [OSM 이용 조건](https://www.openstreetmap.org/copyright)

Python의 osmium, pyshp, pyproj를 사용해 같은 자료로 다시 만들 수 있습니다.

```sh
python scripts/build-light-inventory.py lamps.csv security.zip south-korea-261201.osm.pbf data/light-inventory.json.gz
```

## PHASE 01-C 지역 자료와 보행 연결

`kr-vnl-2025.f32.gz`는 EOG VNL V2.2의 국내 지속광이며 `kr-vnl-2025.json`에 기준 연도·제작 태그·원 격자·SHA-256이 있습니다. `kr-map-context.u8.gz`와 같은 이름의 JSON은 OSM 주변 환경과 공원 경계입니다. `kr-walk.sqlite`는 대구·영양 일대와 경기도 공원 두 곳의 보행 네트워크를 담습니다. OSM 파생 자료는 © OpenStreetMap contributors, ODbL 1.0입니다. `managed-day-access.json`은 칠곡 휴양림 운영자의 일반 일일 개장시간과 OSM 경계를 연결합니다. 경계 주변 좌표에는 시설 운영시간과 후보 자체의 출입 상태를 따로 표시합니다. [자료별 단위·출처·허락](../reports/phase01c/sources.md) · [보행망 재생성](../reports/phase01c/walk.md)

```sh
python scripts/phase01c/build-annual.py average_masked.tif lit_mask.tif
python scripts/phase01c/build-site-context.py south-korea-261201.osm.pbf
python scripts/phase01c/build-walk.py south-korea-261201.osm.pbf data/kr-walk.sqlite
```

## 전국 보행 타일

`kr-walk-tiles/index.json`에는 [Geofabrik의 대한민국 OSM 추출본](https://download.geofabrik.de/asia/south-korea-261201.osm.pbf), 원본 체크섬, 지도 기준 시각, 추출 경계와 권역별 SQLite 파일 이름이 들어 있습니다. © OpenStreetMap contributors의 파생 데이터이며 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)을 따릅니다. 1도 권역 파일에서 요청 인근 0.01도 셀만 읽습니다. 전국 파일이 없는 환경에서는 기존 `kr-walk.sqlite`의 네 구역을 사용합니다.

지도 기준 시각은 2026-12-02 05:58:13 KST입니다. 전국 추출본에는 25개 권역 파일에 채워진 셀 93,395개, 선별된 보행로·공용 도로 1,482,329개와 주차장 53,337개가 있습니다. 구축된 지도에 도로·주차장이 등록되어 있어도 야간 출입 및 현장 시야가 확인된 것으로 해석하지 않습니다.

지도에 공개 보행로와 주차장이 연결된 후보만 검증합니다. 보행 양방향을 확인할 때 보행 일방통행, 방향별 보행 제한, 에스컬레이터, 출입 차단 노드 등을 추출 단계에서 제외합니다. 보행이 포함된 제한인지 모호한 OSM 방향 태그가 붙은 도로 94개는 권역 파일을 읽을 때 경로에서 제외합니다. 기존 소형 자료에서는 원본 태그를 재확인한 디아크 도로 3개에만 복귀 시간을 제공합니다. 걸어가고 돌아오는 시간은 지도 거리와 같은 보행 속도를 사용한 추정치입니다. OSM에 조건부 출입이나 별도 운영시간이 명시된 구간은 일반 보행 경로에 사용하지 않습니다. 지도 연결이 확인된 경우에도 관측 지점과 주차장을 그 시간에 이용할 수 있는 별도의 근거가 필요합니다. [OSM 보행 방향 태그 안내](https://wiki.openstreetmap.org/wiki/Key%3Aoneway%3Afoot)

원본을 내려받아 `osmium==4.3.1` 설치 환경에서 다음 명령으로 재생성합니다. 코드가 원본 MD5를 검증한 뒤 새 출력 디렉터리를 만듭니다.

```sh
python tools/build-walk.py south-korea-261201.osm.pbf data/kr-walk-tiles
```

## 야간 이용과 시야 검증

공개 운영 안내에 근거하는 방문 후보는 `published-night-routes.json`에 실제 관측 좌표, 이용할 주차장, 양방향 보행로의 OSM ID, 시설과 주차장 출처를 기록합니다. 새 후보의 `hours.site`, `hours.parking`, `hours.walk`에는 각각 `checked_date_kst`와 `always_open` 또는 `weekly`(요일 `sun`–`sat`)의 시간 구간을 넣습니다. 날짜별 `dates` 및 `holiday_dates`와 `holidays`로 공지된 휴무를 적용할 수 있습니다. 차량 진입과 출차에 별도 제한이 있는 곳은 `parking_entry`와 `parking_exit`도 기록합니다. 기존 디아크 자료는 `legacyAllHours` 표시로 그 자료에 명시된 개방 근거를 유지합니다.

시야 자료는 실제 관측 좌표에 대한 `skyline.source_url`, `skyline.checked_date_kst`와 방위별 `sectors`의 `from_deg`, `to_deg`, `obstruction_deg`로 관리합니다. 천체 고도를 확인된 장애물의 고도와 비교할 수 있습니다. 계절별 수목, 현장 조명과 당일 통제는 별도 확인이 필요합니다. 지도 경로, 운영시간과 시야 자료는 서로 독립적인 근거입니다.

2026-12-09 KST에 확인한 광나루한강공원은 공개 이용 안내에서 연중 24시간 개방, 시 공식 주차 안내에서 06:00–24:00으로 안내됩니다. 서울시 공개 좌표와 전국 OSM 스냅샷을 대조했을 때 제1주차장에서는 주차장 내부로 이어지는 보행망을 확보하지 못했고, 제2주차장은 내부 도착점에서 확인한 강변 지점 네 곳과의 연결을 검증하지 못했습니다. 등록 후보에는 추가하지 않았습니다. [공원 이용시간](https://english.visitkorea.or.kr/svc/contents/contentsView.do?vcontsId=80362) · [서울시 주차장 이용시간](https://hangang.seoul.go.kr/www/contents/745.do?mid=431) · [서울시 접근시설 좌표](https://data.seoul.go.kr/dataList/OA-23135/S/1/datasetView.do)

2026-12-09 KST에 서울시의 율현공원 상시 개방 안내와 강남구도시관리공단의 밤고개로21길 공영주차장 전일 24시간 운영 안내를 확인했습니다. 공원 북쪽 잔디광장의 실제 위치는 공공 관광 안내로 확인할 수 있습니다. OSM의 [공영주차장 경계](https://www.openstreetmap.org/way/611926636)와 보행 자료의 도로를 대조한 결과 주차장 경계 안으로 이어진 차량 경로가 확인되지 않았습니다. 가장 가까운 포착 지점은 [주거 도로](https://www.openstreetmap.org/way/471748774) 위에 있고 주차장 대표 좌표와 약 39m 차이가 납니다. 차량 도착점과 보행 출발점의 연결을 확인할 수 없어 등록 후보에 넣지 않았습니다. [서울시 공원 개방 안내](https://parks.seoul.go.kr/story/news/detailView.do?bIdx=3270&key=2604070028) · [구 공영주차장 운영시간](https://park.gncity.or.kr/user/html/parkingLocation.html) · [주차장 위치 안내](https://mediahub.seoul.go.kr/archives/2015830) · [한국관광공사 공원 안내](https://access.visitkorea.or.kr/ms/detail.do?cotId=3cbc5cf0-ff8a-4290-ae9f-e03402b4e66c)

## 맨눈으로 별이 많은 하늘의 근거

`naked-eye-sites.json`의 적용 범위는 기록한 야외 관측 좌표입니다. `measurement`에 지상 SQM, 맨눈 한계등급, 또는 검증 자료와 불확실성이 있는 천정 밝기 모델의 값과 단위, 관측·모델 시점, 출처와 적용 범위를 기록합니다. `site`에는 열린 시야와 직접광에 대한 별도의 자료를 기록합니다. 공개 자료의 위치·시야·운영 근거는 다른 좌표로 이동시켜 사용하지 않습니다. 차량 도착점, 주차, 보행 및 야간 출입은 기존 접근 검증으로 판단합니다.

초기 추천은 DarkSky International의 기준을 참고해 SQM 21.2 mag/arcsec² 이상 또는 맨눈 한계등급 +6을 뒷받침하는 근거를 요구합니다. 모델 자료에는 불확실성을 적용한 하한을 비교합니다. 이 기준은 초기 추천에 필요한 보수적인 근거이며 지점의 당일 맨눈 가시성을 보장하지 않습니다. 달빛을 제어한 현장 조사 기준을 참고해 달이 지평선 아래인 천문학적 밤을 찾습니다. 이동 전 실제 예보를 다시 확인할 수 있도록 날짜와 검토 범위를 제공합니다. [DarkSky 하늘 품질 기준](https://darksky.org/what-we-do/international-dark-sky-places/apply/0/) · [현장 조사 방법](https://darksky.org/resources/guides-and-how-tos/how-to-conduct-a-night-sky-quality-survey/0/) · [천문박명 정의](https://aa.usno.navy.mil/faq/RST_defs)

초기 등록은 영양 반딧불이천문대 앞마당 한 곳입니다. 지정 신청서의 맑은 밤 SQM 기록, 앞마당의 맨눈 관측과 조명 관리에 대한 기후에너지환경부 안내, OSM 앞마당 보행로를 연결했습니다. SQM의 조사 좌표는 보행 지점에서 약 39m 떨어져 있고, 당일 또는 보행 지점 자체의 실측값은 없습니다. 주변 지도 주차장 두 곳은 대표 좌표를 차량 도착점으로 가정한 오프라인 검사에서 한 곳은 경계 밖, 다른 한 곳은 보행망까지 5.4m 공백이었습니다. 실제 도착점과 야간 출차 시간이 확인되어야 방문을 권할 수 있습니다. [영양 지정 신청서](https://darksky.org/app/uploads/2015/10/Yeongyang_IDSP_application.pdf#page=47) · [영양 앞마당 안내](https://www.ecotour.go.kr/front/board/area/detail/1197) · [OSM 보행로](https://www.openstreetmap.org/way/1272355353)

기존 VIIRS는 같은 연도·단위로 비교할 수 있는 지역 광해 자료로 선별 순서에 활용합니다. 지상 값이나 볼 수 있는 별 수는 추정하지 않습니다. 전국에서 재사용·배포할 수 있는 천정 하늘 밝기 모델 자료는 아직 적용하지 않았습니다. [VIIRS 자료 명세](https://eogdata.mines.edu/products/vnl/index.html)

2026-12-09 KST에 Globe at Night의 2015~2025년 공개 CSV를 확인했습니다. 경북대 대구캠퍼스 반경 약 80km에 해당하는 124건 중 맨눈 한계등급 +6 이상은 2건이었습니다. 두 기록 모두 구름이 있었고, 해당 지점의 열린 시야와 야간 왕복 접근을 함께 확인할 자료가 부족해 추천 근거로 등록하지 않았습니다. [NSF NOIRLab Globe at Night 공개 관측 자료](https://globeatnight.org/maps-data/)

### 대구 출발 후보 재조사

2026-12-09 KST에 아래 공개 자료를 대조했습니다. 경상북도 제2차 빛공해 방지계획의 검색 가능한 본문에는 SQM 장비 설명이 있으나, 이 조사에서 사용할 관측지별 측정 좌표와 값을 확보하지 못했습니다. 두 곳 모두 추천 등록에 필요한 근거를 더 확보해야 합니다. [경상북도 방지계획 보고서](https://www.gb.go.kr/Common/board_egov/download.jsp?B_STEP=514748700&B_ORDER=2)

| 조사 후보 | 확인된 자료 | 추가로 필요한 근거 |
|---|---|---|
| 합천 황매산 정상주차장 일대 | 정부 정책주간지에 정상주차장 24시간 운영과 야간 탐방 동선이 소개됩니다. | 별을 보는 정확한 좌표의 지상 SQM·맨눈 한계등급 또는 해당 좌표에 적용 가능한 검증된 하늘 밝기 모델, 시야와 직접광 자료, 주차장 진입점에서 그 지점까지 이어지는 왕복 보행 검증. |
| 영천 보현산 일대 | 영천시는 연구 천문대의 주간 공개와 천문과학관의 야간 프로그램을 따로 안내합니다. | 연구시설과 별개인 공개 맨눈 관측 지점의 밝기와 시야 자료, 해당 주차장·보행로의 출입 및 출차 증거. |

[황매산 공개 주차·탐방 안내](https://gonggam.korea.kr/newsContentView.es?mid=a12503000000&news_id=fe6002e5-b302-465a-8ef1-c36a29c48d64) · [영천시 보현산 FAQ](https://www.yc.go.kr/tour/contents.do?mId=0605000000)

## 주차장 맨눈 관측

`parking-observation-sites.json`에는 실제 주차장의 지도 식별자·좌표와 같은 부지의 시야, 운영 또는 통제 근거를 연결합니다. OSM 원본에서 이미 추출한 권역별 SQLite의 주차장 레코드만 읽어 차량 경로의 도로 끝점과 대조합니다. 장소 이름이 같거나 좌표가 가깝다는 이유로 주차장 진입을 확인했다고 처리하지 않습니다. OSM에서 같은 주차 구역 안에 있는 것으로 확인된 개방 전망 지점도 후보로 조사합니다. 주차장 위치와 개방 표기만 있고 같은 부지에서 바로 볼 수 있다는 근거가 없는 곳은 보류합니다.

- **거린사슴전망대 주차장(제주 서귀포).** 2026-12-09 KST에 제주관광공사가 같은 부지의 전망대 야간 이용과 간이매점 앞 주차를 함께 안내하는 것을 확인했습니다. 주차장과 전망 지점은 전국 OSM 원본에서 약 7m 떨어져 있습니다. 별도 주차 운영 및 출차 시간의 근거를 확보하지 못해 방문 추천은 보류합니다. 해당 주차장 일대의 지상 하늘 밝기 실측은 없습니다. [제주관광공사 야간 안내](https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013886) · [주차장](https://www.openstreetmap.org/way/375163861) · [전망 지점](https://www.openstreetmap.org/node/3785584607)
- **육백마지기 상부 주차장(강원 평창).** 평창군 관광 안내는 주차장에서 이동 없이 트인 풍경을 볼 수 있다고 설명합니다. 별도의 동절기 공고에 따라 2026-11-30부터 2027-04-01까지 주차장 폐쇄를 적용합니다. 이 기간 밖의 야간 주차 운영시간은 아직 확인하지 못했습니다. [평창군 관광 안내](https://tour.pc.go.kr/Home/H20000/H20100/H20101/html) · [동절기 운영 공고](https://pc.go.kr/portal/government/government-notification?noticeMgrNo=42810) · [주차장](https://www.openstreetmap.org/way/1530261287)

주변 야간광을 먼저 비교하고 해당 주차장의 예보와 현장 공개 근거를 함께 봅니다. 실측이 없는 유망 주차장에는 기존 관측 점수 정책의 밝은 야간광 참고값을 선별에 재사용합니다. 월간 자료는 관측·주변 샘플·최신성 정책을 적용하며, 연간 자료를 쓸 때는 양수인 중앙 픽셀과 누락 없는 3×3 범위가 있어야 합니다. 이 기준은 밝은 조명의 영향을 받을 수 있는 후보를 거르는 제품 기준입니다. 하늘 밝기나 실제 별 가시성으로 환산하지 않습니다.

배편을 제외하는 자동차 길찾기의 탐색 범위에 제주와 울릉 본섬을 별도로 적용합니다. 육지 자료의 본섬 경계를 사용하며, 다른 연안 섬은 도로 연결 가능성이 있어 후보로 남깁니다. 추천 전에는 카카오 차량 경로의 실제 도착점이 등록한 주차장 부지에 들어오는지 확인합니다.

**황매산 정상주차장(경남 합천).** 2026-12-09 KST에 24시간 주차 운영, 무인정산 출차, 정상주차장에서의 별 관측과 주변 유도등에 관한 공개 자료를 대조했습니다. 별 볼 자리는 같은 공개 자료에 명시된 정상주차장 부지 자체입니다. 관광휴게소와 전망데크의 운영시간은 적용하지 않습니다. OSM 주차장 표면에서 차량 경로 도착점을 확인하도록 등록했습니다. 당일 도로 통제와 현장 맨눈 가시성은 미확인입니다. [24시간 운영 및 무인 출차](https://www.gne.go.kr/magazine/user/bbs/BD_selectBbs.do?q_bbsDocNo=2559308&q_bbsSn=1392) · [정상주차장 주변 야간 관측과 유도등](https://www.shop.or.kr/bbs/board.php?bo_table=news&page=857&wr_id=11366) · [관광안내소와 정상주차장](https://access.visitkorea.or.kr/opentour/detail.do?cotId=91c5c6c1-3fbd-48a8-ae6e-12c5d942b392) · [주차장](https://www.openstreetmap.org/way/1216965800)

2026-12-10 KST에 황매산 정상주차장의 카카오 주차장 장소 ID, 이름, 도로명 주소를 한국관광공사의 주차장 안내와 대조했습니다. 카카오 표시 핀은 OSM 주차장 폴리곤 밖에 있으며, 같은 핀에 대한 카카오 차량 경로의 실제 도착점은 폴리곤 안으로 확인됐습니다. 다시 조회할 때도 세 가지 등록 정보와 실제 차량 경로 도착점을 확인합니다. [카카오맵 등록](https://place.map.kakao.com/690862961) · [한국관광공사 주차장 안내](https://access.visitkorea.or.kr/opentour/detail.do?cotId=91c5c6c1-3fbd-48a8-ae6e-12c5d942b392)

### 권역별 야간 이용 확인

2026-12-11 KST에 카카오 로컬의 주차장 분류와 관광·운영 자료를 대조했습니다. 이번 조사에서 확인한 후보는 아래 조건의 근거를 더 확보할 때까지 보류합니다. 거린사슴전망대는 카카오 주차장 ID가 일치하고 야간 이용 근거가 부족한 경우에만 제주관광정보센터를 문의처로 표시합니다.

| 지역·후보 | 확인한 자료 | 보류 사유 |
|---|---|---|
| 제주 거린사슴전망대 주차장 | [카카오맵 등록](https://place.map.kakao.com/20512978) · [제주관광공사 야간 관측 안내](https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013886) · [제주관광정보센터](https://www.visitjeju.net/kr/tourInfo/inquiry?menuId=DOM_000001703002001001&tap=one) | 같은 부지의 전망 공간에서 야간 관측을 안내하지만 주차장 진입·출차 시간은 미확인입니다. |
| 제주 1100고지휴게소 주차장 | [카카오맵 등록](https://place.map.kakao.com/20848368) · [제주관광공사 야간 관측 안내](https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013886) | 주차장 위치와 일대 야간 관측 안내를 확인했습니다. 주차장 자체의 야간 운영과 출차는 미확인입니다. |
| 강원 강릉 안반데기 주차장 | [카카오맵 등록](https://place.map.kakao.com/1240332452) · [강릉 바우길](https://www.baugil.org/html/course/17course.html) | 공개 동선은 주차장에서 별도 전망 지점으로 이어집니다. 주차장 안에서의 관측과 야간 출차는 미확인입니다. |
| 강원 화천 조경철천문대 주차장 | [카카오맵 등록](https://place.map.kakao.com/1553937336) · [운영기관 주차 안내](https://smart.science.go.kr/board/view.action?boardId=BBS_0000002&dataSid=7974&menuCd=DOM_000000101004004000&startPage=12) · [주차장 관측 취재](https://www.kado.net/news/articleView.html?idxno=1229206) | 주차장 관측 근거는 등록했습니다. 12월 11일 동두천역 출발 차량 경로 약 94분을 조회했지만, 패키지 OSM에서 주차장 경계를 확인하지 못해 실제 진입을 검증할 수 없었습니다. 현재 동절기 야간 진입·출차 시간도 미확인입니다. |
| 강원 정선 타임캡슐공원 주차장 | [카카오맵 등록](https://place.map.kakao.com/20587937) · [정선군 관광](https://www.jeongseon.go.kr/tour/jeongseontour/attractions?contentSeq=44&mode=read) · [한국관광공사 야간 관측 소개](https://korean.visitkorea.or.kr/detail/rem_detail.do?cotid=234b24ca-0b99-4a12-b3bc-80b6a0e1c427) | 공원과 주차장 안내를 확인했습니다. 주차장 안의 관측 지점과 주차장 자체의 야간 운영·출차는 미확인입니다. |
| 수서역 출발 · 경기 가평 별빛정원 | [경기관광공사 방문 안내](https://ggtour.or.kr/travel-info/tourism-info/cb5e531b-7cdc-41f1-b064-76eac3f3874d) · [가평군 시설 정비 안내](https://gp.go.kr/portal/selectBbsNttView.do?bbsNo=81&key=471&nttNo=206237) · [인근 OSM 주차장](https://www.openstreetmap.org/way/1429218262) | 카카오 로컬에서 공원 명칭은 확인했습니다. 인근 OSM 주차장 경계의 주차장 분류와 별빛정원 주차장 명칭 검색에서는 같은 주차장 등록을 찾지 못했습니다. 공원 상시개방 안내에는 개별 주차장의 야간 진입·출차 조건이 명시되어 있지 않습니다. |
| 수서역 출발 · 경기 양평 중미산천문대 | [양평군 관광 안내](https://tour.yp21.go.kr/www/selectTourCntntsWebView.do?key=69&pageIndex=2&pageUnit=6&searchCnd=all&sortTy=HIT&tourNo=182) | 카카오 로컬에 천문대가 등록돼 있습니다. 별도 주차장 명칭이나 인근 OSM 데이터에서 실제 주차 구역을 확인하지 못했습니다. 천문대 관람 운영을 주차장 이용 근거로 적용하지 않았습니다. |
| 경기 연천 당포성 주차장 | [연천군 주차장 준공 자료](https://festival.yeoncheon.go.kr/DATA/download/mayor/cts5183/4-2.pdf#page=1) · [연천군 별빛축제 안내](https://yeoncheon.go.kr/tour/contents.do?key=4950) | 별 관측 명소와 주차장 준공을 확인했습니다. 카카오 로컬 주차장 검색에서는 등록을 확인하지 못했으며, 주차장 부지에서의 시야와 상시 야간 주차·출차도 확인되지 않았습니다. |
| 충남 보령 무창포해수욕장 제1공영주차장 | [카카오맵 등록](https://place.map.kakao.com/20563456) · [보령시 주차장 공공데이터 재게시본](https://life.ttpk.co.kr/parking/14743) · [OSM 주차장 경계](https://www.openstreetmap.org/way/1031334182) | 공영주차장 24시간 운영 자료를 등록했습니다. 12월 11일 보령시청 출발 약 19분의 카카오 경로가 주차장 경계 안에서 끝났습니다. 해변 일대의 개방과 별 관측 자료는 주차장 자체의 시야나 조명 근거로 사용하지 않습니다. |
| 충북 충주 수주팔봉 주차장 | [카카오맵 등록](https://place.map.kakao.com/2043184677) · [충북 관광 안내](https://tour.chungbuk.go.kr/www/selectTourCntnts.do?key=60&searchMainSe=ATTR&tourNo=1289) · [OSM 주차장 경계](https://www.openstreetmap.org/way/1437075215) | 카카오 핀은 경계 안이지만, 12월 11일 음성군청 출발 약 39분의 카카오 경로는 경계 밖에서 끝났습니다. 야영 구역 안내만으로 별도 주차장의 야간 이용과 같은 부지의 시야를 확인할 수 없습니다. |
| 영월역 출발 · 강원 정선 만항재와 함백산 제1주차장 | [카카오맵 만항재 주차장](https://place.map.kakao.com/823164891) · [카카오맵 함백산 제1주차장](https://place.map.kakao.com/634518518) · [국립공원공단 탐방안내도](https://npmbc.knps.or.kr/front/portal/visit/parkMap.do?parkId=122200#page=1) | 만항재 주차장 핀에 해당하는 OSM 경계를 확보하지 못했습니다. 별도로 등록이 일치한 함백산 제1주차장의 차량 경로는 영월역에서 약 59분이었으나 [해당 OSM 경계](https://www.openstreetmap.org/way/684001868) 밖에서 끝났습니다. 두 주차장 모두 같은 부지의 시야와 야간 출차 자료가 부족합니다. |

출발지와 맞닿는 관측 격자는 전체 검토 예산 안에서 먼저 주차장 검증 기회를 받습니다. 격자의 인접 여부는 조회 순서에만 쓰입니다. 실제 후보 비교, 운전 한도와 결과에 표시할 시간은 카카오 편도 차량 경로를 사용합니다.

맨눈 주차 관측은 지정한 날짜와 시각 안에서, 날짜가 열려 있으면 최대 7일 동안 확인한 주차장 중 편도 차량 시간이 짧은 곳을 먼저 고릅니다. 기본 방문 추천에는 조회된 편도 120분 이하만 표시합니다. 왕복 약 4시간을 넘는 이동을 별도 선택으로 두기 위한 서비스 기준이며, 지역·날짜 조회나 차량 경로 탐색을 중단하는 한도가 아닙니다. 사용자가 원거리 이동을 허용한 경우에는 실제 편도 시간과 함께 안내할 수 있습니다. 사용자가 별도로 지정한 운전 한도는 항상 적용합니다.

### 차량으로 접근할 수 있는 공개 관측 장소

일반 맨눈 관측은 주차가 확인된 기존 후보와 공개 전망 지점을 실제 편도 주행 시간으로 비교합니다. OSM에서는 이름이 있는 개방형 전망 지점 가운데 이용시간 자료가 있거나 공개 접근 표기가 있는 지점을 검토합니다. 해당 지점과 도로가 지도에서 같은 연결점을 공유하는 경로를 확인한 뒤 실제 차량 도착점을 연결 도로와 대조합니다. 야간 이용은 해당 지점의 운영 자료나 같은 부지의 24시간 공개 지도 자료로 확인합니다. 별도 운영시간과 통제 자료가 있으면 적용합니다. 지역당 공개 지점은 기존 12개 예보 후보 예산 중 최대 4개까지 검토합니다.

`public-observation-sites.json`은 공개 운영 근거와 관측 좌표, 차량 접근점을 연결합니다. 차량 경로가 실제 확인한 접근점과 같은 지점으로 이어지는지 평가할 때에만 도로 좌표 보정 오차 40m를 허용합니다. 출발지에서 후보까지는 카카오 편도 주행 시간으로 비교합니다. 접근 지점만 확인된 후보에는 주차 위치나 출차 시간이 제공되지 않습니다. 주차가 확인된 곳을 명시한 요청에는 공개 장소 분기를 적용하지 않습니다.

가평 별빛정원은 경기도의 야간 개방과 야외 시야 안내, 화악터널 앞 차량 접근 안내, OSM 전망 지점을 대조해 등록했습니다. 2026-12-11 KST에 수서역 출발은 약 142분으로 기본 120분 표시 범위를 넘었고 가평군청 출발은 약 43분이었습니다. 가평 별빛정원 한 곳을 대상으로 한 로컬 실조회에서 12월 11일 23시부터 자정까지의 후보와 주차 미확인 상태가 반환됐습니다. 구름과 달빛 조건은 요청 시각마다 다시 평가합니다. [경기관광공사 시설·개방 안내](https://ggtour.or.kr/travel-info/tourism-info/cb5e531b-7cdc-41f1-b064-76eac3f3874d) · [경기도 차량 접근 안내](https://gnews.gg.go.kr/news/news_detail.do?number=202510021105394613C049&page=1&s_code=C401) · [OSM 전망 지점](https://www.openstreetmap.org/node/13138069038)

전망 지점의 운영시간·출입 제한을 담은 `parking-viewpoint-hours.json`은 위와 동일한 전국 Geofabrik PBF와 복제 시각을 사용합니다. © OpenStreetMap contributors, [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)입니다. 복제 시각이 일치하는 자료에서만 운영 태그를 적용합니다. 함께 조회한 주차장과 전망 지점의 운영 근거는 각각 판정합니다.

```sh
python tools/extract-parking-viewpoints.py south-korea-261201.osm.pbf data/parking-viewpoint-hours.json \
  --md5 b23bc2ac06625e859820c5b1f757c39d \
  --source https://download.geofabrik.de/asia/south-korea-261201.osm.pbf
```

## 지역 관측 검색 경계

`south-korea-adm1.json.gz`에는 브이월드 법정구역 2023-07-29 배포본을 WGS84로 변환·단순화한 자료에서 17개 시·도 경계를 추출해 담았습니다. 지역 검색 범위를 정하는 일반화된 경계이며 현장 출입 판정에는 쓰지 않습니다. 출처는 국토교통부 국가공간정보포털과 공공데이터포털입니다. [원본 제공과 이용 조건](https://www.data.go.kr/data/15123903/openapi.do) · [가공 자료와 변환 조건](https://github.com/KnellBalm/kr-admin-geojson#출처-및-가공)

`south-korea-adm2.json.gz`는 같은 법정구역 원본에서 가공한 시·군·구 250건의 `sig.geojson`을 gzip으로 압축했습니다. 비자치구가 있는 시는 그 구의 경계를 모아 검색합니다. 제주 동쪽 검색은 제주 시·도 경계 내부에서 동경 126.70° 이상을 적용합니다. [국토교통부 법정구역 정보](https://www.data.go.kr/data/15123903/openapi.do) · [고정된 가공 원본](https://github.com/KnellBalm/kr-admin-geojson/blob/3a859f2a45be8acf8237d9eefd9565f99cc603da/sig.geojson)

`south-korea-coastline.json.gz`는 Natural Earth 1:10m 해안선의 v5.1.2 벡터 저장소에서 대한민국 주변에 걸치는 선분을 추출한 자료입니다. 해안 검색은 지도 해안선에서 500m 이내의 지점을 비교합니다. 일반화된 해안선이므로 작은 섬과 세부 해안의 누락·위치 차이가 생길 수 있습니다. 현장 접근과 야간 이용은 별도 자료로 판정합니다. [고정된 가공 원본](https://github.com/nvkelso/natural-earth-vector/blob/v5.1.2/geojson/ne_10m_coastline.geojson) · [Natural Earth 이용 조건](https://www.naturalearthdata.com/about/terms-of-use/)

거린사슴전망대의 좌표는 저장된 OSM 전망대 노드에서 확인했고, 제주관광공사의 야간 관측 안내와 한국관광공사 관광정보를 옮긴 이용 시간 자료를 2026-12-11에 대조했습니다. 전망대는 지역 검색에서만 사용합니다. [OSM](https://www.openstreetmap.org/node/3785584607) · [비짓제주](https://www.visitjeju.net/kr/detail/view?contentsid=CNTS_200000000013886) · [이용 시간 자료](https://ktourmap.com/spotDetails.jsp?contentId=3015782)
