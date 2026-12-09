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
