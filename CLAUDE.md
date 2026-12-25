# japan-coverage-check

日本のストリートビュー撮影時期（季節・年・月・年月）の分布を見る GeoGuessr 学習用の静的サイト。
公開リポジトリ（akkiira723/japan-coverage-check）。`main` の `/docs` が GitHub Pages で配信される
（https://akkiira723.github.io/japan-coverage-check/）。push するとそのまま公開される。

## スタック

ビルド工程なし。`docs/` の素の HTML / CSS / JS + Leaflet・d3-contour（CDN）。
データ変換は Python（`shapely`, `numpy`）。

## コマンド

- ローカル確認: `python -m http.server 8765 --directory docs` → http://localhost:8765/
- データ変換のみ: `python scripts/build_data.py [入力JSON]`（Windows では `PYTHONIOENCODING=utf-8` を付ける）
- データ更新して公開: `.\update.ps1`（`-NoPush` で push なし）

## どこに何があるか

- 使い方・更新手順・近似の注意点・出典 → `README.md`
- `docs/app.js` — 画面のすべて。`computeArea()` が範囲モード（格子ごとの優勢カテゴリ → 輪郭抽出）、
  `drawPoints()` が地点モード、`DIMS` が色分けの定義
- `scripts/build_data.py` — 元 JSON → `docs/data/*`。`power_of()` に電力会社エリアの割り当て規則

<important if="docs/data/ 配下のファイルを編集しようとしている場合">
`docs/data/**` は `scripts/build_data.py` の生成物。手で編集せず、スクリプトを直して再生成する。
</important>

<important if="電力会社エリアや都道府県の割り当てを変更する場合">
変更後は `build_data.py` の出力（都道府県別・電力会社別の件数）を確認し、README の「注意点」と食い違わないようにする。
</important>
