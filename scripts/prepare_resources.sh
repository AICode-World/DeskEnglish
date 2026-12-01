#!/usr/bin/env bash
# 统一词库构建入口：CI 与本地都调用此脚本，避免两处逻辑漂移
#
# 流程：
#   1. 下载 ECDICT（77 万词条，MIT）到 .cache/
#   2. 下载医学词典 7z 到 .cache/ 并用 py7zr 解压
#   3. 构建 13 个考试词库 + 1 个专业词典库
#   4. 任一步骤数据源不可用时，退化为演示词库并明确告警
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

MED_BASE="https://raw.githubusercontent.com/HikaruSama233/Chinese-English-dictionary-of-medical-and-health/master"
DIAG_7Z="$CACHE/diagnoseData.7z"
HYG_7Z="$CACHE/medicalHygienDict.7z"
DIAG_TSV="$CACHE/med_diag/diagnoseData0.tsv"
HYG_TXT="$CACHE/med_hyg/medicalHygienDict.txt"

have_ecdict=0
have_med=0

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

echo "== 1/4 获取 ECDICT =="
if download "$ECDICT_URL" "$ECDICT_CSV"; then
  echo "  ECDICT 就绪 ($(du -h "$ECDICT_CSV" | cut -f1))"
  have_ecdict=1
else
  echo "  [WARN] ECDICT 不可用，将退化为演示词库"
fi

echo "== 2/4 获取医学词典 =="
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
  have_med=1
  echo "  医学词典就绪"
else
  echo "  [WARN] 医学词典不可用，将跳过专业词典库"
fi

echo "== 3/4 构建词库 =="
if [ "$have_ecdict" = "1" ]; then
  python3 scripts/build_from_ecdict.py --ecdict "$ECDICT_CSV" || exit 1
else
  echo "  使用演示词库（不是正式数据）"
  python3 scripts/build_wordbanks.py --demo-only || exit 1
  # 演示模式下若词典数据缺失，清掉可能残留的旧词典库以免校验失败
  if [ "$have_med" = "0" ] && [ ! -f "$RES/dictionary.db" ]; then
    echo "  提示: 无 dictionary.db，全局搜索将只覆盖考试词库"
  fi
fi

echo "== 4/4 构建专业词典库 =="
if [ "$have_med" = "1" ]; then
  DIAG_ARG=""
  HYG_ARG=""
  [ -s "$DIAG_TSV" ] && DIAG_ARG="--diag $DIAG_TSV"
  [ -s "$HYG_TXT" ] && HYG_ARG="--hygien $HYG_TXT"
  python3 scripts/build_dictionary.py $DIAG_ARG $HYG_ARG || exit 1
else
  echo "  跳过（无数据源）"
fi

echo
echo "词库产物:"
ls -lh "$RES"/*.db 2>/dev/null | awk '{print "  " $9, $5}'