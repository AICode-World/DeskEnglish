#!/usr/bin/env bash
# 统一词库构建入口：CI 与本地都调用此脚本，避免两处逻辑漂移
#
# 流程：
#   1. 下载 ECDICT（77 万词条，MIT）到 .cache/
#   2. 下载 Open English WordNet 2025 到 .cache/
#   3. 下载医学词典 7z 到 .cache/ 并用 py7zr 解压
#   4. 构建 13 个考试词库 + 1 个专业词典库
#
# 构建是确定性的：缺少任何正式数据源都直接失败。早期演示词表已删除，
# 不允许用少量占位数据覆盖正式词库。
#
# 用法：
#   bash scripts/prepare_resources.sh          # 正常构建（联网）
#   bash scripts/prepare_resources.sh --offline # 只用本地缓存
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

CACHE="$ROOT/.cache"
RES="$ROOT/apps/desktop/src-tauri/resources"
OFFLINE=0
for arg in "$@"; do
  case "$arg" in
    --offline) OFFLINE=1 ;;
  esac
done

mkdir -p "$CACHE" "$RES"

ECDICT_CSV="$CACHE/ecdict.csv"
ECDICT_URL="https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv"

WORDNET_XML="$CACHE/english-wordnet-2025.xml.gz"
WORDNET_URL="https://en-word.net/static/english-wordnet-2025.xml.gz"

MED_BASE="https://raw.githubusercontent.com/HikaruSama233/Chinese-English-dictionary-of-medical-and-health/master"
DIAG_7Z="$CACHE/diagnoseData.7z"
HYG_7Z="$CACHE/medicalHygienDict.7z"
DIAG_TSV="$CACHE/med_diag/diagnoseData0.tsv"
HYG_TXT="$CACHE/med_hyg/medicalHygienDict.txt"

download() {
  # $1=url $2=out
  if [ -s "$2" ]; then
    echo "  已缓存: $(basename "$2")"
    return 0
  fi
  if [ "$OFFLINE" = "1" ]; then
    return 1
  fi
  echo "  下载: $1"
  curl -sSL --max-time 900 -o "$2" "$1" || return 1
  [ -s "$2" ] || return 1
  return 0
}

echo "== 1/5 获取 ECDICT =="
if ! download "$ECDICT_URL" "$ECDICT_CSV"; then
  echo "[FAIL] ECDICT 不可用。"
  echo "       联网运行，或把 ecdict.csv 放到 $ECDICT_CSV 后使用 --offline。"
  exit 1
fi
echo "  ECDICT 就绪 ($(du -h "$ECDICT_CSV" | cut -f1))"

echo "== 2/5 获取 Open English WordNet 2025 =="
if ! download "$WORDNET_URL" "$WORDNET_XML"; then
  echo "[FAIL] Open English WordNet 2025 不可用。"
  echo "       联网运行，或把 english-wordnet-2025.xml.gz 放到 $WORDNET_XML 后使用 --offline。"
  exit 1
fi
echo "  Open English WordNet 2025 就绪 ($(du -h "$WORDNET_XML" | cut -f1))"

echo "== 3/5 获取医学词典 =="
NEED_MED=0
if [ ! -s "$DIAG_TSV" ] || [ ! -s "$HYG_TXT" ]; then
  NEED_MED=1
fi
if [ "$NEED_MED" = "1" ]; then
  if download "$MED_BASE/diagnoseData.7z" "$DIAG_7Z" \
     && download "$MED_BASE/medicalHygienDict.7z" "$HYG_7Z"; then
    if python3 -c "import py7zr" 2>/dev/null || pip install --quiet py7zr 2>/dev/null; then
      python3 - "$DIAG_7Z" "$CACHE/med_diag" "$HYG_7Z" "$CACHE/med_hyg" <<'PY' || true
import os, sys, py7zr
diag, diag_out, hyg, hyg_out = sys.argv[1:5]
for src, out in ((diag, diag_out), (hyg, hyg_out)):
    if not os.path.exists(src):
        continue
    os.makedirs(out, exist_ok=True)
    with py7zr.SevenZipFile(src, 'r') as z:
        z.extractall(out)
PY
    fi
  fi
fi
if [ -s "$DIAG_TSV" ] || [ -s "$HYG_TXT" ]; then
  echo "  医学词典就绪"
else
  echo "[FAIL] 医学词典不可用。"
  echo "       联网运行，或在 .cache/ 准备解压后的医学词典后使用 --offline。"
  exit 1
fi

echo "== 4/5 构建考试词库 =="
python3 scripts/build_from_ecdict.py --ecdict "$ECDICT_CSV" || exit 1

echo "== 5/5 构建专业词典库 =="
DIAG_ARG=""
HYG_ARG=""
[ -s "$DIAG_TSV" ] && DIAG_ARG="--diag $DIAG_TSV"
[ -s "$HYG_TXT" ] && HYG_ARG="--hygien $HYG_TXT"
python3 scripts/build_dictionary.py \
  $DIAG_ARG \
  $HYG_ARG \
  --wordnet "$WORDNET_XML" \
  --ecdict "$ECDICT_CSV" || exit 1

echo
echo "词库产物:"
ls -lh "$RES"/*.db 2>/dev/null | awk '{print "  " $9, $5}'
