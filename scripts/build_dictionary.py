"""
构建仅供全局检索的专业词典 dictionary.db。

专业词典与背单词词库分离：
  - english_study_words 才会进入取词和 FSRS 复习；
  - dictionary 只供搜索面板查询，不写学习计划、不创建复习卡片。

数据源：
  1. 汉英医疗卫生词典 / 诊断学大辞典（现有医学词典数据）
  2. Open English WordNet 2025（法律、金融、经济、计算机领域关系）
  3. ECDICT（专业术语的中文释义）

Open English WordNet:
  https://github.com/globalwordnet/english-wordnet
  许可证：CC BY 4.0 + Princeton WordNet License

ECDICT:
  https://github.com/skywind3000/ECDICT
  许可证：MIT

用法：
  python scripts/build_dictionary.py \
    --diag .cache/med_diag/diagnoseData0.tsv \
    --hygien .cache/med_hyg/medicalHygienDict.txt \
    --wordnet .cache/english-wordnet-2025.xml.gz \
    --ecdict .cache/ecdict.csv
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import argparse
import collections
import csv
import gzip
import os
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = ROOT / "apps" / "desktop" / "src-tauri" / "resources"
DEFAULT_WORDNET = ROOT / ".cache" / "english-wordnet-2025.xml.gz"
DEFAULT_ECDICT = ROOT / ".cache" / "ecdict.csv"

WORDNET_SOURCE = "WordNet 2025 + ECDICT"

DDL = """
CREATE TABLE IF NOT EXISTS dictionary (
  id          INTEGER PRIMARY KEY,
  term        TEXT NOT NULL,
  term_lower  TEXT NOT NULL,
  zh          TEXT,
  en          TEXT,
  field       TEXT,
  source      TEXT,
  definition  TEXT
);
CREATE INDEX IF NOT EXISTS idx_dict_term  ON dictionary(term_lower);
CREATE INDEX IF NOT EXISTS idx_dict_field ON dictionary(field);
CREATE TABLE IF NOT EXISTS dictionary_meta (key TEXT PRIMARY KEY, value TEXT);
"""

# 章节 → 医学子领域。顺序很重要：更具体的匹配必须排在前面。
CHAPTER_FIELD = [
    ("现代医学", "medical"),
    ("中医", "tcm"),
    ("卫生保健", "public_health"),
    ("医疗机构", "health_admin"),
    ("医疗", "clinical"),
]

# Open English WordNet 的领域 Synset。一个领域可以包含多个相关学科节点，
# 例如金融同时覆盖 finance、accounting、banking、investment 和 stock exchange。
# 生成器会读取这些节点的 domain_topic 反向关系，以及 has_domain_topic 子主题。
DOMAIN_TARGETS = {
    "legal": {
        "oewn-08458195-n",  # law / jurisprudence
    },
    "finance": {
        "oewn-06160103-n",  # finance
        "oewn-01100873-n",  # corporate finance
        "oewn-05670377-n",  # accounting
        "oewn-01101341-n",  # investing / investment
        "oewn-04330164-n",  # stock exchange
        "oewn-13330021-n",  # tax / taxation
        "oewn-01102563-n",  # banking
        "oewn-01102178-n",  # banking transactions
        "oewn-13354252-n",  # investment funds
    },
    "economics": {
        "oewn-06158935-n",  # economics
        "oewn-06159692-n",  # game theory
    },
    "computer": {
        "oewn-06138021-n",  # computer science
        "oewn-03086983-n",  # computer
        "oewn-00930762-n",  # programming
        "oewn-92463238-n",  # machine learning
        "oewn-03088689-n",  # computer graphics
        "oewn-05674544-n",  # computer simulation
        "oewn-04611634-n",  # World Wide Web
        "oewn-03585784-n",  # internet
        "oewn-00952816-n",  # computer technology
    },
}

PROFESSIONAL_FIELDS = frozenset(DOMAIN_TARGETS)
TERM_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 .,'’/&+\-]*$")
DOMAIN_GLOSS_MARKERS = {
    "legal": re.compile(
        r"\(\s*(?:law|legal|jurisprudence|common law|civil law|criminal law)\s*\)",
        re.I,
    ),
    "finance": re.compile(
        r"\(\s*(?:finance|financial|accounting|banking|stock market|stock exchange|taxation)\s*\)",
        re.I,
    ),
    "economics": re.compile(
        r"\(\s*(?:economics|economic|economy|game theory|commerce|trade)\s*\)",
        re.I,
    ),
    "computer": re.compile(
        r"\(\s*(?:computer science|computing|computer|programming|information technology)\s*\)",
        re.I,
    ),
}
DOMAIN_GLOSS_HINTS = {
    "legal": re.compile(
        r"\b(?:law|legal|court|judicial|statute|enforceable|liabilit|plaintiff|defendant)\w*\b",
        re.I,
    ),
    "finance": re.compile(
        r"\b(?:finance|financial|money|capital|stock|share|bond|loan|credit|debit|asset|tax|account|investment|bank|interest|value|property|equity|corporation)\w*\b",
        re.I,
    ),
    "economics": re.compile(
        r"\b(?:econom|market|price|inflation|consumption|production|supply|demand|utility|monetary|fiscal|trade)\w*\b",
        re.I,
    ),
    "computer": re.compile(
        r"\b(?:comput|software|hardware|algorithm|program|database|network|internet|data|digital|code|server|protocol)\w*\b",
        re.I,
    ),
}

# WordNet 的领域标注并不覆盖所有基础术语，例如 contract 有明确法律释义，
# 却没有 domain_topic 边。这里仅补“必须能查到”的领域根词；释义仍全部来自
# WordNet + ECDICT，不维护手写词表。
ESSENTIAL_TERMS = {
    "legal": (
        "contract",
        "agreement",
        "court",
        "judge",
        "jury",
        "appeal",
        "crime",
        "tort",
        "evidence",
        "trial",
        "property",
        "right",
        "statute",
        "jurisdiction",
        "lawsuit",
        "damages",
        "liability",
    ),
    "finance": (
        "money",
        "bank",
        "loan",
        "credit",
        "debit",
        "asset",
        "liability",
        "stock",
        "bond",
        "investment",
        "interest",
        "tax",
        "accounting",
        "audit",
        "mortgage",
        "dividend",
        "capital",
        "fund",
        "revenue",
        "expense",
        "budget",
        "currency",
        "exchange",
        "insurance",
        "finance",
    ),
    "economics": (
        "economy",
        "market",
        "supply",
        "demand",
        "price",
        "inflation",
        "deflation",
        "trade",
        "monopoly",
        "competition",
        "labor",
        "production",
        "consumption",
        "utility",
        "gross domestic product",
        "recession",
        "fiscal policy",
        "money supply",
        "economics",
    ),
    "computer": (
        "algorithm",
        "software",
        "hardware",
        "computer",
        "program",
        "programming",
        "database",
        "network",
        "internet",
        "data",
        "code",
        "server",
        "encryption",
        "protocol",
        "interface",
        "operating system",
        "compiler",
        "memory",
    ),
}


def pick_field(chapter: str, type_: str = "") -> str:
    """按章节/分类名判定医学子领域（列表有序匹配）。"""
    text = " ".join(x for x in (chapter, type_) if x)
    for key, value in CHAPTER_FIELD:
        if key in text:
            return value
    return "medical"


def clean(value: object, limit: int = 0) -> str:
    if value is None:
        return ""
    text = str(value).replace("\\n", "；").replace("\r", " ")
    text = re.sub(r"\s+", " ", text).strip()
    if limit and len(text) > limit:
        text = text[:limit] + "…"
    return text


def normalize_term(value: object) -> str:
    return clean(value).replace("_", " ").casefold()


def definition_score(field: str, definition: str) -> int:
    """优先选带领域标注、再选领域关键词更多的释义。"""
    score = 100 if DOMAIN_GLOSS_MARKERS[field].search(definition) else 0
    score += len(DOMAIN_GLOSS_HINTS[field].findall(definition)) * 10
    return score


def read_tsv(path: Path, encoding: str = "utf-16"):
    with path.open("r", encoding=encoding, newline="") as file:
        yield from csv.DictReader(file, delimiter="\t")


def load_diagnose(path: Path) -> list[dict]:
    """《诊断学大辞典》：id,type,subtype,zh,eng,description。"""
    rows = []
    for row in read_tsv(path):
        english = clean(row.get("eng"))
        chinese = clean(row.get("zh"))
        description = clean(row.get("description"), 500)
        if not english:
            continue
        first = re.split(r"[;；]", english)[0].strip()
        if not first:
            continue
        rows.append(
            {
                "term": first,
                "zh": chinese if chinese and not chinese.isdigit() else "",
                "en": english,
                "field": "medical",
                "source": "诊断学大辞典",
                "definition": description or chinese,
            }
        )
    return rows


def load_hygien(path: Path) -> list[dict]:
    """《汉英医疗卫生词典》：id,chapter,type,subtype,subsubtype,zh,eng。"""
    rows = []
    for row in read_tsv(path):
        english = clean(row.get("eng"))
        chinese = clean(row.get("zh"))
        chapter = row.get("chapter") or ""
        type_ = row.get("type") or ""

        # 章节行（只有 chapter 或 type，没有具体词条）
        if english and not chinese and not row.get("subtype"):
            continue
        if not english and not chinese:
            continue

        term = english or chinese
        if term.isdigit():
            continue
        rows.append(
            {
                "term": term,
                "zh": chinese,
                "en": english,
                "field": pick_field(chapter, type_),
                "source": "汉英医疗卫生词典",
                "definition": chinese,
            }
        )
    return rows


def load_wordnet(path: Path):
    """返回四个专业领域的术语，以及构建统计。"""
    target_to_field = {
        target: field
        for field, targets in DOMAIN_TARGETS.items()
        for target in targets
    }
    lexemes: dict[str, str] = {}
    synset_members: dict[str, list[str]] = {}
    synset_definitions: dict[str, str] = {}
    lemma_synsets: dict[str, set[str]] = collections.defaultdict(set)
    lemma_display: dict[str, str] = {}
    term_synsets: dict[str, set[str]] = collections.defaultdict(set)
    subtopic_targets: dict[str, set[str]] = collections.defaultdict(set)
    found_targets: set[str] = set()

    def local_name(tag: str) -> str:
        return tag.rsplit("}", 1)[-1]

    with gzip.open(path, "rb") as file:
        for _, element in ET.iterparse(file, events=("end",)):
            tag = local_name(element.tag)
            if tag == "LexicalEntry":
                entry_id = element.attrib.get("id", "")
                lemma = next(
                    (
                        child.attrib.get("writtenForm", "")
                        for child in element
                        if local_name(child.tag) == "Lemma"
                    ),
                    "",
                )
                if entry_id and lemma:
                    lexemes[entry_id] = lemma
                element.clear()
                continue

            if tag != "Synset":
                continue

            synset_id = element.attrib.get("id", "")
            members = element.attrib.get("members", "").split()
            synset_members[synset_id] = members
            synset_definitions[synset_id] = next(
                (
                    clean(child.text)
                    for child in element
                    if local_name(child.tag) == "Definition"
                ),
                "",
            )
            for member_id in members:
                lemma = clean(lexemes.get(member_id, "").replace("_", " "))
                key = normalize_term(lemma)
                if key:
                    lemma_synsets[key].add(synset_id)
                    lemma_display.setdefault(key, lemma)

            field = target_to_field.get(synset_id)
            if field:
                found_targets.add(synset_id)
                term_synsets[field].add(synset_id)

            for relation in element:
                if local_name(relation.tag) != "SynsetRelation":
                    continue
                relation_type = relation.attrib.get("relType", "")
                target = relation.attrib.get("target", "")

                # 普通词义 → 领域节点，例如 contract → law。
                if relation_type == "domain_topic" and target in target_to_field:
                    term_synsets[target_to_field[target]].add(synset_id)

                # 领域节点 → 子主题，例如 computer science → machine learning。
                if field and relation_type == "has_domain_topic":
                    subtopic_targets[field].add(target)

            element.clear()

    missing_targets = set(target_to_field) - found_targets
    if missing_targets:
        raise ValueError(
            "Open English WordNet 缺少预期领域节点: {}".format(
                ", ".join(sorted(missing_targets))
            )
        )

    for field, targets in subtopic_targets.items():
        term_synsets[field].update(targets)

    terms: dict[str, dict[str, set[str]]] = {field: {} for field in DOMAIN_TARGETS}
    for field, synsets in term_synsets.items():
        for synset_id in synsets:
            definition = synset_definitions.get(synset_id, "")
            for member_id in synset_members.get(synset_id, []):
                term = clean(lexemes.get(member_id, "").replace("_", " "))
                key = normalize_term(term)
                if (
                    not key
                    or len(term) > 120
                    or len(term.split()) > 12
                    or not TERM_RE.fullmatch(term)
                ):
                    continue
                entry = terms[field].setdefault(
                    key,
                    {"term": term, "definitions": set()},
                )
                if definition:
                    entry["definitions"].add(definition)

    # 补齐 WordNet 领域关系未标注、但属于领域基础词汇的术语。
    missing_essential = []
    for field, essential_terms in ESSENTIAL_TERMS.items():
        for term in essential_terms:
            key = normalize_term(term)
            synsets = lemma_synsets.get(key, set())
            if not synsets:
                missing_essential.append("{}({})".format(term, field))
                continue
            definitions = {
                synset_definitions[synset_id]
                for synset_id in synsets
                if synset_definitions.get(synset_id)
            }
            entry = terms[field].setdefault(
                key,
                {
                    "term": lemma_display.get(key, term),
                    "definitions": set(),
                },
            )
            entry["definitions"].update(definitions)

    if missing_essential:
        raise ValueError(
            "Open English WordNet 缺少基础领域术语: {}".format(
                ", ".join(missing_essential)
            )
        )

    stats = {
        field: {
            "synsets": len(term_synsets[field]),
            "terms": len(terms[field]),
        }
        for field in DOMAIN_TARGETS
    }
    return terms, stats


def load_ecdict_translations(path: Path, wanted: set[str]) -> dict[str, str]:
    """只保留 WordNet 术语需要的中文释义，避免把 77 万条全载入内存。"""
    translations: dict[str, str] = {}
    with path.open("r", encoding="utf-8", newline="") as file:
        for row in csv.DictReader(file):
            key = normalize_term(row.get("word"))
            if key not in wanted or key in translations:
                continue
            translation = clean(row.get("translation"), 700)
            if translation:
                translations[key] = translation
    return translations


def wordnet_rows(wordnet_path: Path, ecdict_path: Path) -> tuple[list[dict], dict]:
    terms_by_field, stats = load_wordnet(wordnet_path)
    wanted = set().union(*(terms.keys() for terms in terms_by_field.values()))
    translations = load_ecdict_translations(ecdict_path, wanted)

    rows = []
    for field, terms in terms_by_field.items():
        for key, entry in terms.items():
            chinese = translations.get(key, "")
            english_definitions = sorted(
                entry["definitions"],
                key=lambda definition: (
                    -definition_score(field, definition),
                    len(definition),
                ),
            )
            english_note = "；".join(english_definitions[:3])
            if chinese and english_note:
                definition = "{}\n英文释义：{}".format(chinese, english_note)
            else:
                definition = chinese or english_note
            if not definition:
                definition = entry["term"]
            rows.append(
                {
                    "term": entry["term"],
                    "term_lower": key,
                    "zh": chinese,
                    "en": entry["term"],
                    "field": field,
                    "source": WORDNET_SOURCE,
                    "definition": definition,
                }
            )

    return rows, {
        "stats": stats,
        "translated": sum(1 for row in rows if row["zh"]),
        "total": len(rows),
    }


def prepare_medical_rows(rows: list[dict]) -> list[dict]:
    prepared = []
    for row in rows:
        term = clean(row.get("term"))
        if not term:
            continue
        prepared.append(
            {
                "term": term,
                "term_lower": normalize_term(term),
                "zh": clean(row.get("zh")),
                "en": clean(row.get("en")),
                "field": clean(row.get("field")) or "medical",
                "source": clean(row.get("source")),
                "definition": clean(row.get("definition")),
            }
        )
    return prepared


def dedupe(records: list[dict]) -> list[dict]:
    """同一领域同一个检索词只保留一条，优先保留中文信息更完整的一条。"""
    picked: dict[tuple[str, str], dict] = {}
    for record in records:
        key = (record["field"], record["term_lower"])
        current = picked.get(key)
        if current is None:
            picked[key] = record
            continue
        current_score = (bool(current["zh"]), bool(current["definition"]), len(current["definition"]))
        next_score = (bool(record["zh"]), bool(record["definition"]), len(record["definition"]))
        if next_score > current_score:
            picked[key] = record
    return list(picked.values())


def build(out_dir: Path, records: list[dict]) -> tuple[int, list[tuple[str, int]]]:
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / "dictionary.db"
    temp_path = out_dir / "dictionary.db.tmp"
    for candidate in (temp_path,):
        if candidate.exists():
            candidate.unlink()

    records = dedupe(records)
    conn = sqlite3.connect(temp_path)
    try:
        conn.executescript(DDL)
        conn.executemany(
            "INSERT INTO dictionary "
            "(term, term_lower, zh, en, field, source, definition) "
            "VALUES (?,?,?,?,?,?,?)",
            [
                (
                    record["term"],
                    record["term_lower"],
                    record["zh"],
                    record["en"],
                    record["field"],
                    record["source"],
                    record["definition"],
                )
                for record in records
            ],
        )
        conn.execute(
            "INSERT OR REPLACE INTO dictionary_meta VALUES ('entry_count', ?)",
            (str(len(records)),),
        )
        conn.execute(
            "INSERT OR REPLACE INTO dictionary_meta VALUES ('built_at', datetime('now'))"
        )
        conn.commit()

        count = conn.execute("SELECT COUNT(*) FROM dictionary").fetchone()[0]
        fields = conn.execute(
            "SELECT field, COUNT(*) FROM dictionary "
            "GROUP BY field ORDER BY COUNT(*) DESC"
        ).fetchall()
    finally:
        conn.close()

    os.replace(temp_path, path)
    return count, fields


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--diag", help="诊断学大辞典 diagnoseData0.tsv")
    parser.add_argument("--hygien", help="汉英医疗卫生词典 medicalHygienDict.txt")
    parser.add_argument(
        "--wordnet",
        default=str(DEFAULT_WORDNET),
        help="Open English WordNet 2025 XML.GZ",
    )
    parser.add_argument(
        "--ecdict",
        default=str(DEFAULT_ECDICT),
        help="ECDICT CSV（用于专业术语中文释义）",
    )
    parser.add_argument("--output-dir", default=str(DEFAULT_OUT))
    args = parser.parse_args()

    wordnet_path = Path(args.wordnet)
    ecdict_path = Path(args.ecdict)
    if not wordnet_path.is_file():
        print("[FAIL] 找不到 Open English WordNet: {}".format(wordnet_path))
        return 1
    if not ecdict_path.is_file():
        print("[FAIL] 找不到 ECDICT: {}".format(ecdict_path))
        return 1
    if not args.diag and not args.hygien:
        print("[FAIL] 至少需要 --diag 或 --hygien 之一，保留医学词典")
        return 1

    print("=" * 68)
    print("构建专业词典库（仅全局搜索，不进入复习）")
    print("=" * 68)

    medical_rows: list[dict] = []
    if args.diag and Path(args.diag).is_file():
        rows = load_diagnose(Path(args.diag))
        print("  诊断学大辞典      {:>7d} 条".format(len(rows)))
        medical_rows.extend(rows)
    elif args.diag:
        print("[FAIL] 找不到诊断学大辞典: {}".format(args.diag))
        return 1

    if args.hygien and Path(args.hygien).is_file():
        rows = load_hygien(Path(args.hygien))
        print("  汉英医疗卫生词典  {:>7d} 条".format(len(rows)))
        medical_rows.extend(rows)
    elif args.hygien:
        print("[FAIL] 找不到汉英医疗卫生词典: {}".format(args.hygien))
        return 1

    professional_rows, wordnet_stats = wordnet_rows(wordnet_path, ecdict_path)
    print(
        "  Open English WordNet 2025  {:>7d} 条（{} 条有 ECDICT 中文释义）".format(
            wordnet_stats["total"], wordnet_stats["translated"]
        )
    )
    for field in ("legal", "finance", "economics", "computer"):
        stats = wordnet_stats["stats"][field]
        print(
            "    {:<10s} {:>4d} 个领域节点 / {:>4d} 个术语".format(
                field, stats["synsets"], stats["terms"]
            )
        )

    records = prepare_medical_rows(medical_rows) + professional_rows
    count, fields = build(Path(args.output_dir), records)

    print()
    print("写入 dictionary.db，共 {} 条".format(count))
    print("按领域:")
    for field, field_count in fields:
        print("  {:<14s} {:>7d}".format(field, field_count))
    return 0


if __name__ == "__main__":
    sys.exit(main())
