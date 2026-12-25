"""japan-seasons-tagged.json をサイト用データ (docs/data/) に変換する。

使い方:
    python scripts/build_data.py [入力JSON]

既定の入力: ../Vali/output/japan-seasons-tagged.json
入力の各地点は {"lat","lng","heading","panoId","extra":{"tags":["年","月","年月","季節", ...]}}。
5 つ目以降のタグ（例: ビッグブラー）は無視する。

出力:
    docs/data/points.json       地点データ（列指向）
    docs/data/meta.json         元JSONの作成日時・件数など
    docs/data/prefectures.json  都道府県境界（表示用）
    docs/data/power.json        電力会社エリア境界（表示用）
"""
import collections
import datetime
import json
import pathlib
import sys

import numpy as np
import shapely
from shapely.geometry import shape, mapping
from shapely.ops import unary_union

ROOT = pathlib.Path(__file__).resolve().parent.parent
GEO = ROOT / "scripts" / "geo"
OUT = ROOT / "docs" / "data"
DEFAULT_SRC = ROOT.parent / "Vali" / "output" / "japan-seasons-tagged.json"
MIN_LOCATIONS = 50_000

SEASONS = ["春", "夏", "秋", "冬"]
PREF_NAMES = [
    "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県",
    "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県",
    "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
    "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県",
    "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
]
POWER_NAMES = ["北海道電力", "東北電力", "東京電力", "中部電力", "北陸電力", "関西電力", "中国電力", "四国電力", "九州電力", "沖縄電力"]
HOKKAIDO, TOHOKU, TOKYO, CHUBU, HOKURIKU, KANSAI, CHUGOKU, SHIKOKU, KYUSHU, OKINAWA = range(10)

# 都道府県コード → 電力会社（分割県は多数派。例外は power_of() で上書き）
PREF_POWER = {1: HOKKAIDO, 47: OKINAWA}
PREF_POWER.update({p: TOHOKU for p in (2, 3, 4, 5, 6, 7, 15)})
PREF_POWER.update({p: TOKYO for p in (8, 9, 10, 11, 12, 13, 14, 19)})
PREF_POWER.update({p: CHUBU for p in (20, 21, 22, 23, 24)})
PREF_POWER.update({p: HOKURIKU for p in (16, 17, 18)})
PREF_POWER.update({p: KANSAI for p in (25, 26, 27, 28, 29, 30)})
PREF_POWER.update({p: CHUGOKU for p in (31, 32, 33, 34, 35)})
PREF_POWER.update({p: SHIKOKU for p in (36, 37, 38, 39)})
PREF_POWER.update({p: KYUSHU for p in (40, 41, 42, 43, 44, 45, 46)})

# 静岡県: 富士川以東は東京電力
SHIZUOKA_EAST = {
    "沼津市", "熱海市", "三島市", "伊東市", "御殿場市", "下田市", "裾野市", "伊豆市", "伊豆の国市",
    "東伊豆町", "河津町", "南伊豆町", "松崎町", "西伊豆町", "函南町", "清水町", "長泉町", "小山町",
}
# 富士市・富士宮市は富士川で分かれる。富士川のおおよその流路 (緯度, 経度)
FUJI_RIVER = [(35.00, 138.640), (35.115, 138.638), (35.155, 138.628), (35.19, 138.610),
              (35.225, 138.572), (35.268, 138.530), (35.40, 138.500)]
# 福井県: 美浜町以西（嶺南のうち敦賀市を除く）は関西電力
FUKUI_KANSAI = {"美浜町", "若狭町", "小浜市", "おおい町", "高浜町"}
MIE_KANSAI = {"御浜町", "紀宝町"}
KAGAWA_CHUGOKU = {"土庄町", "小豆島町", "直島町"}


def fuji_river_lng(lat):
    lats = [p[0] for p in FUJI_RIVER]
    lngs = [p[1] for p in FUJI_RIVER]
    return float(np.interp(lat, lats, lngs))


def power_of(pref, name, lat, lng):
    """都道府県コード・市区町村名・座標から電力会社を返す。

    市区町村より細かい境界（旧町村・大字単位）は緯度経度での近似。
    """
    if pref == 22:
        if name in SHIZUOKA_EAST:
            return TOKYO
        if name in ("富士市", "富士宮市"):
            return TOKYO if lng > fuji_river_lng(lat) else CHUBU
        return CHUBU
    if pref == 18:
        return KANSAI if name in FUKUI_KANSAI else HOKURIKU
    if pref == 21:
        if name == "飛騨市" and lng >= 137.25:  # 旧神岡町
            return HOKURIKU
        if name == "郡上市" and lat > 35.97 and lng < 136.80:  # 石徹白
            return HOKURIKU
        return CHUBU  # 関ケ原町のごく一部（関西電力）は無視
    if pref == 24:
        if name in MIE_KANSAI:
            return KANSAI
        if name == "熊野市":
            # 新鹿・二木島など北東の海岸部は中部電力、それ以外は関西電力
            return CHUBU if (lng > 136.115 and lat > 33.895) else KANSAI
        return CHUBU
    if pref == 28:
        if name == "赤穂市" and lng < 134.325:  # 福浦
            return CHUGOKU
        return KANSAI
    if pref == 37:
        return CHUGOKU if name in KAGAWA_CHUGOKU else SHIKOKU
    if pref == 38:
        if name == "上島町":
            return CHUGOKU
        if name == "今治市" and ((lng > 133.005 and lat > 34.115) or lat > 34.165):  # 大島・伯方島・大三島・関前
            return CHUGOKU
        return SHIKOKU
    return PREF_POWER[pref]


def load_municipalities():
    geoms, prefs, names = [], [], []
    for path in sorted((GEO / "municipalities").glob("*.json")):
        pref = int(path.stem)
        with open(path, encoding="utf-8") as f:
            for feat in json.load(f)["features"]:
                if not feat.get("geometry"):
                    continue
                props = feat["properties"]
                geoms.append(shapely.make_valid(shape(feat["geometry"])))
                prefs.append(pref)
                names.append(props.get("N03_004") or props.get("N03_003") or "")
    return geoms, np.array(prefs), names


def round_coords(geom, digits=4):
    def r(c):
        if isinstance(c[0], (int, float)):
            return [round(c[0], digits), round(c[1], digits)]
        return [r(x) for x in c]
    m = mapping(geom)
    return {"type": m["type"], "coordinates": r(m["coordinates"])}


def write_json(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    print(f"  {path.relative_to(ROOT)}: {path.stat().st_size / 1024:.0f} KB")


def main():
    src = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SRC
    if not src.exists():
        sys.exit(f"入力ファイルがありません: {src}")
    with open(src, encoding="utf-8-sig") as f:
        data = json.load(f)
    locations = data["customCoordinates"] if isinstance(data, dict) else data
    n = len(locations)
    if n < MIN_LOCATIONS:
        sys.exit(f"地点数が {n} しかありません（{MIN_LOCATIONS} 未満）。入力ファイルを確認してください")

    lat = np.empty(n)
    lng = np.empty(n)
    ym_raw, season, heading, pano = [], [], [], []
    for i, loc in enumerate(locations):
        tags = (loc.get("extra") or {}).get("tags") or []
        if len(tags) < 4 or not tags[2].isdigit() or len(tags[2]) != 6 or tags[3] not in SEASONS:
            sys.exit(f"想定外のタグです: {tags} (lat={loc.get('lat')}, lng={loc.get('lng')})")
        if tags[2] != f"{int(tags[0])}{int(tags[1]):02d}" or not 1 <= int(tags[1]) <= 12:
            sys.exit(f"年月タグが不整合です: {tags}")
        lat[i], lng[i] = loc["lat"], loc["lng"]
        ym_raw.append(int(tags[2]))
        season.append(SEASONS.index(tags[3]))
        heading.append(int(round(loc.get("heading") or 0)) % 360)
        pano.append(loc.get("panoId") or "")

    print(f"{n} 地点を読み込みました。市区町村を判定中…")
    geoms, muni_pref, muni_name = load_municipalities()
    tree = shapely.STRtree(geoms)
    pts = shapely.points(lng, lat)
    muni = np.full(n, -1)
    pi, gi = tree.query(pts, predicate="intersects")
    muni[pi] = gi
    missing = np.where(muni < 0)[0]
    if len(missing):
        muni[missing] = tree.nearest(pts[missing])
        far = shapely.distance(pts[missing], np.array(geoms, dtype=object)[muni[missing]])
        print(f"  境界外 {len(missing)} 地点は最近傍の市区町村に割り当て（最大 {far.max() * 111:.1f} km）")

    pref = muni_pref[muni]
    power = np.array([power_of(int(pref[i]), muni_name[muni[i]], lat[i], lng[i]) for i in range(n)])

    yms = sorted(set(ym_raw))
    ym_index = {v: i for i, v in enumerate(yms)}

    OUT.mkdir(parents=True, exist_ok=True)
    print("出力:")
    write_json(OUT / "points.json", {
        "n": n,
        "yms": yms,
        "lat": [int(round(v * 1e5)) for v in lat],
        "lng": [int(round(v * 1e5)) for v in lng],
        "ym": [ym_index[v] for v in ym_raw],
        "season": season,
        "pref": [int(v) for v in pref],
        "power": [int(v) for v in power],
        "heading": heading,
        "pano": pano,
    })

    mtime = datetime.datetime.fromtimestamp(src.stat().st_mtime).astimezone()
    write_json(OUT / "meta.json", {
        "sourceCreatedAt": mtime.isoformat(timespec="seconds"),
        "sourceFile": src.name,
        "builtAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "count": n,
        "seasons": SEASONS,
        "prefectures": PREF_NAMES,
        "powers": POWER_NAMES,
    })

    # 表示用の境界: 都道府県
    with open(GEO / "prefectures.json", encoding="utf-8") as f:
        pref_fc = json.load(f)
    feats = []
    for feat in pref_fc["features"]:
        code = PREF_NAMES.index(feat["properties"]["N03_001"]) + 1
        feats.append({"type": "Feature", "properties": {"id": code},
                      "geometry": round_coords(shape(feat["geometry"]))})
    assert len(feats) == 47
    write_json(OUT / "prefectures.json", {"type": "FeatureCollection", "features": feats})

    # 表示用の境界: 電力会社エリア（市区町村ごとに、そこにある地点の多数決で所属を決めて結合）
    votes = collections.defaultdict(collections.Counter)
    for m, p in zip(muni, power):
        votes[int(m)][int(p)] += 1
    groups = collections.defaultdict(list)
    for m, geom in enumerate(geoms):
        if m in votes:
            company = votes[m].most_common(1)[0][0]
        else:
            c = geom.representative_point()
            company = power_of(int(muni_pref[m]), muni_name[m], c.y, c.x)
        groups[company].append(geom)
    feats = []
    for company in range(len(POWER_NAMES)):
        merged = unary_union(groups[company]).buffer(0.002).buffer(-0.002).simplify(0.003)
        feats.append({"type": "Feature", "properties": {"id": company}, "geometry": round_coords(merged, 3)})
    write_json(OUT / "power.json", {"type": "FeatureCollection", "features": feats})

    print("都道府県別:")
    counts = collections.Counter(int(v) for v in pref)
    print("  " + " ".join(f"{PREF_NAMES[p - 1]}{counts[p]}" for p in range(1, 48)))
    empty = [PREF_NAMES[p - 1] for p in range(1, 48) if counts[p] == 0]
    if empty:
        sys.exit(f"地点が 0 件の都道府県があります: {empty}")
    print("電力会社別:")
    counts = collections.Counter(int(v) for v in power)
    print("  " + " ".join(f"{POWER_NAMES[p]}{counts[p]}" for p in range(len(POWER_NAMES))))
    print(f"元JSONの作成日時: {mtime:%Y-%m-%d %H:%M}")


if __name__ == "__main__":
    main()
