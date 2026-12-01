"""
专业词库构建：医学 / 法律 / 金融 / 计算机 / 商务

ECDICT 没有专业领域标签，因此采用「领域词表 × ECDICT 词条」的方式：
  1. 每个领域内置一份种子词表（学科通用高频术语）
  2. 到 ECDICT 中取释义、音标、词频
  3. 同一领域内经 seed 去重后写入
  4. 未在 ECDICT 命中的词丢弃并报告（避免编造释义）

不同领域之间【允许重叠】（例如 economy 同时属金融与商务），
只在同一领域内部去重。

用法：python scripts/build_domain_books.py --ecdict path/to/ecdict.csv
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import argparse
import csv
import os
import re
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT = ROOT / "apps" / "desktop" / "src-tauri" / "resources"

DDL = """
CREATE TABLE IF NOT EXISTS english_study_words (
  id          TEXT PRIMARY KEY,
  word        TEXT NOT NULL UNIQUE,
  phonetic    TEXT,
  phonetic_uk TEXT,
  phonetic_us TEXT,
  definition  TEXT NOT NULL,
  example     TEXT,
  book_tag    TEXT,
  freq_rank   INTEGER,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_words_book ON english_study_words(book_tag);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""

WORD_RE = re.compile(r"^[a-zA-Z][a-zA-Z'\-]*$")

# ── 领域种子词表 ──────────────────────────────────────────────
# 每行一个词，尽量只收该领域的通用术语，不收生僻专有名词。
DOMAINS = {
    "medical": {
        "name": "医学英语",
        "words": """
        abdomen acute ailment anatomy anesthesia antibiotic antibody antigen
        artery autoimmune bacteria benign biopsy bladder blood bone brain
        cancer cardiac cardiovascular cell chronic clinic clinical coma
        congenital contagious coronary cyst deficiency dementia dental
        dermatitis diabetes diagnose diagnosis diarrhea disease disorder
        dosage drug edema embryo epidemic epilepsy esophagus fatigue fever
        fetus fracture gastritis gene genetic gland glucose heart hepatitis
        hormone hospital immune immunization infection inflammation influenza
        injection injury insulin intestine kidney lesion leukemia liver lung
        lymph malignant malnutrition medication medicine membrane metabolism
        migraine muscle nausea nerve neurology nurse nutrition obesity
        oncology orthopedic parasite pathogen pathology patient pediatric
        pharmacy physician physiology plasma pneumonia pregnancy prescription
        prognosis protein psychiatry pulse rabies radiation recovery remedy
        renal respiratory retina rheumatic saliva scan secretion seizure
        serum skeleton skin spasm spine spleen stroke surgeon surgery symptom
        syndrome syringe therapy thermometer thyroid tissue tumor ulcer
        ultrasound urine vaccination vaccine vein virus vitamin vomit ward
        wound x-ray
        """,
    },
    "legal": {
        "name": "法律英语",
        "words": """
        acquittal adjourn adjudicate affidavit allegation amend amendment appeal
        arbitration arson assault attorney bail bankruptcy bench bequest breach
        brief burden case caveat certificate clause codicil compensation
        complainant compliance confiscate consent constitution contempt contract
        contractual conviction counsel court covenant creditor custody damages
        defendant defense deposition disclose discovery dismiss dismissal dispute
        divorce docket due easement embezzlement enforce equity escrow estate
        evidence evict eviction exhibit felony fiduciary file foreclosure
        fraud grievance guarantor hearing heir homicide indemnity injunction
        innocent interest interrogate judge judgment judicial judiciary
        jurisdiction jury justice juvenile landlord larceny lawsuit lawyer
        lease legacy legislation legislature liability libel license lien
        litigation malfeasance manslaughter mediation misdemeanor mortgage
        motion negligence notary nullify objection offence offender ordinance
        pardon parole patent penal perjury petition plaintiff plea pledge
        precedent probate proceeding prosecute prosecutor provision proxy
        quash recognition referendum regulation remand repeal representation
        restitution retainer revoke robbery ruling sanction sentence settle
        settlement solicitor statute statutory subpoena sue suit summons
        tenant testimony tort trademark transcript treaty trial tribunal
        trustee validity verdict violation warrant will witness writ
        """,
    },
    "finance": {
        "name": "金融英语",
        "words": """
        amortization appreciation arbitrage arrears asset audit balance bankrupt
        bankruptcy benchmark bid bond bonus broker budget capital cash collateral
        commodity compound consolidate consumer credit creditor currency
        debenture debt debtor deficit deflation deposit depreciation derivative
        devalue discount dividend earning equity exchange expenditure export
        fee finance fiscal fluctuation forecast forfeit fund futures gain
        gross growth hedge holding import income inflation insolvency installment
        insurance interest inventory invest investment investor invoice issue
        liability liquidate liquidity loan loss margin market maturity merger
        monetary money monopoly mortgage mutual negotiate net nominal offer
        option outlay overdraft ownership payment pension portfolio premium
        principal profit promoter proportion prospectus quota quotation rate
        ratio rebate receipt recession redeem refund remittance repayment
        revenue saving security shareholder share subsidy surplus tariff
        taxation taxpayer tender transaction transfer treasury turnover
        underwrite valuation value venture volatility wage warrant wealth
        withdrawal yield
        """,
    },
    "computer": {
        "name": "计算机英语",
        "words": """
        algorithm allocation annotation application architecture array
        artificial assembly asynchronous authentication backend backup bandwidth
        binary bit block buffer byte cache callback certificate client cluster
        codec compiler compile component compression concurrent configuration
        console constant container controller cookie credential cursor
        database debug decimal declare decode decrypt default dependency
        deploy deployment deprecated descriptor device directory disk
        distributed document domain download driver dynamic emulate encode
        encrypt encryption endpoint engine enterprise entry exception execute
        executable extension framework function garbage gateway graphical
        handler hardware header hexadecimal hierarchical host identifier
        import index inheritance initialize input instance integer interface
        interpreter iterate kernel keyword latency layer library license
        linker loop machine macro memory metadata method microservice migration
        middleware module monitor mount multicore namespace network node
        object offline online operand operator optimize output overflow
        package packet parallel parameter parser partition password patch
        payload performance permission persistence pipeline pixel platform
        pointer poll port portability precompile prefix primitive procedure
        process processor profile program protocol provider proxy query
        queue quota recursion redundancy refresh register registry render
        repository request resolution resource response restore result
        retrieval rollback root runtime sample scalability schema scope script
        secure security segment semaphore sequence serialization server
        service session shell socket software source specification stack
        standard statement storage stream structure studio subroutine
        subscribe superclass switch syntax system table tag template
        terminal thread throughput token topology trace traffic transaction
        transform translate transmission transport tree trigger tuple type
        unicode unique update upgrade upload user utility validation variable
        vendor version virtual visualization volume webhook widget wrapper
        """,
    },
    "business": {
        "name": "商务英语",
        "words": """
        acquisition agenda alliance appointment appraisal asset auction
        authority bargain benefit bid bonus brand budget campaign capital
        cargo certificate chairman client collaborate commission committee
        commodity competition competitor complaint compliance concession
        conference conglomerate consultant consumer contract contractor
        corporate corporation cost deadline dealing dealership deficit
        delegate delivery demand department director distribute distribution
        distributor dividend division dossier draft endorse enterprise
        entrepreneur equity establish estimate executive exhibition expense
        export facility factory feedback fee finance firm franchise freight
        fund goods grant gross headquarters import incentive incorporate
        industry inflation initiative innovation inspection insurance
        inventory invest invoice labor launch lease liability license
        logistics management manager manufacture margin market marketing
        merger negotiate negotiation objective offer operate order outsource
        packaging partner partnership patent performance personnel plant
        policy portfolio premises premium price procedure produce product
        productivity profit promotion proposal prospectus purchase quality
        quantity quotation recruit recruitment reduce refund region
        register regulation reimbursement retailer revenue salary schedule
        sector shareholder shipment shortage source stakeholder standard
        stock strategy submit subsidiary supplier supply surplus survey
        target tax tender terms trade trademark transaction transfer
        turnover venture voucher wage warranty wholesale workforce workload
        """,
    },
}


def norm(w):
    return w.strip().lower()


def clean_definition(text):
    d = re.sub(r"\s*\n\s*", "；", text or "")
    d = d.replace("\\n", "；").strip()
    if len(d) > 300:
        d = d[:300] + "…"
    return d


def load_domain_entries(ecdict_path):
    """一次扫描 ECDICT，把各领域种子词中命中的词条收集起来"""
    wanted = {}
    for tag, cfg in DOMAINS.items():
        for w in cfg["words"].split():
            wanted.setdefault(norm(w), set()).add(tag)

    found = {}
    with open(ecdict_path, "r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            word = (row.get("word") or "").strip()
            if not word or not WORD_RE.match(word):
                continue
            key = norm(word)
            tags = wanted.get(key)
            if not tags:
                continue
            translation = (row.get("translation") or "").strip()
            if not translation:
                continue

            frq_s = (row.get("frq") or "").strip()
            freq = int(frq_s) if frq_s.isdigit() and int(frq_s) > 0 else 0
            phonetic = (row.get("phonetic") or "").strip()

            entry = {
                "word": word,
                "phonetic": phonetic,
                "definition": clean_definition(translation),
                "frq": freq,
            }
            for t in tags:
                found.setdefault(t, {})[key] = entry  # 同领域内去重

    return found


def write_book(out_dir, tag, name, entries):
    path = out_dir / "{}.db".format(tag)
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    conn.executescript(DDL)

    rows = []
    for i, e in enumerate(entries, 1):
        rows.append((
            "{}-{:05d}".format(tag, i),
            e["word"],
            e["phonetic"],
            e["phonetic"],
            e["phonetic"],
            e["definition"],
            "",
            tag,
            i,
        ))
    conn.executemany(
        "INSERT OR IGNORE INTO english_study_words "
        "(id, word, phonetic, phonetic_uk, phonetic_us, definition, example, book_tag, freq_rank) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('name', ?)", (name,))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('source', ?)", ("ECDICT(MIT) + 领域词表",))
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM english_study_words").fetchone()[0]
    conn.close()
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ecdict", required=True)
    ap.add_argument("--output-dir", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    if not os.path.exists(args.ecdict):
        print("找不到 ECDICT:", args.ecdict)
        return 1

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 64)
    print("构建专业词库")
    print("=" * 64)

    found = load_domain_entries(args.ecdict)

    total = 0
    for tag, cfg in DOMAINS.items():
        seed_count = len(set(norm(w) for w in cfg["words"].split()))
        entries = list(found.get(tag, {}).values())
        entries.sort(key=lambda e: (e["frq"] == 0, e["frq"] or 0, e["word"].lower()))

        missing = seed_count - len(entries)
        if not entries:
            print("  [跳过] {} 无命中".format(tag))
            continue
        n = write_book(out_dir, tag, cfg["name"], entries)
        total += n
        print(
            "  {:10s} 种子 {:3d} -> 命中 {:3d} {:>4d} 词".format(
                tag, seed_count, len(entries),
                "(-{})".format(missing) if missing else ""
            )
        )

    print()
    print("合计 {} 词".format(total))
    return 0


if __name__ == "__main__":
    sys.exit(main())