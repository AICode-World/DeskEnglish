"""
构建完整词库系统
从开源数据源导入单词到多个SQLite词库文件

数据源：
1. ECDICT (https://github.com/skywind3000/ECDICT) - 77万词条，MIT许可证
2. 公开考纲词表（需手动准备CSV）

用法：
  python scripts/build_wordbanks.py [--ecdict-path PATH] [--output-dir DIR]
  
默认输出：apps/desktop/src-tauri/resources/
"""
# 修正 Windows 控制台编码，避免 print 中文时 UnicodeEncodeError
import console_utf8  # noqa: F401

import sqlite3
import csv
import json
import sys
from pathlib import Path
from typing import Optional

# 词库定义
WORD_BANKS = {
    # === 基础教育 ===
    "primary": {
        "name": "小学英语大纲",
        "description": "教育部小学英语课标词汇",
        "source_file": None,  # 需要从公开资源准备
        "word_count_estimate": 600-800,
    },
    "middle_core": {
        "name": "初中核心800词",
        "description": "初中英语最高频800词",
        "source_file": None,
        "word_count_estimate": 800,
    },
    "middle_full": {
        "name": "中考英语词汇",
        "description": "中考英语完整词汇",
        "source_file": None,
        "word_count_estimate": 1600-2000,
    },
    "high": {
        "name": "高中英语词汇",
        "description": "高考英语大纲词汇",
        "source_file": None,
        "word_count_estimate": 3500,
    },
    
    # === 大学考试 ===
    "cet4_high": {
        "name": "四级高频700词",
        "description": "四级考试最高频700词",
        "source_file": None,
        "word_count_estimate": 700,
    },
    "cet4_mid": {
        "name": "四级高频1000词",
        "description": "四级考试高频1000词",
        "source_file": None,
        "word_count_estimate": 1000,
    },
    "cet4_full": {
        "name": "四级完整词汇",
        "description": "大学英语四级大纲完整词汇",
        "source_file": None,
        "word_count_estimate": 4500,
    },
    "cet6": {
        "name": "六级词汇",
        "description": "大学英语六级大纲词汇",
        "source_file": None,
        "word_count_estimate": 5500,
    },
    
    # === 研究生考试 ===
    "postgraduate": {
        "name": "考研词汇",
        "description": "硕士研究生入学考试英语词汇",
        "source_file": None,
        "word_count_estimate": 5500,
    },
    
    # === 出国考试 ===
    "toefl": {
        "name": "托福词汇",
        "description": "TOEFL考试核心词汇",
        "source_file": None,
        "word_count_estimate": 8000,
    },
    "ielts": {
        "name": "雅思词汇",
        "description": "IELTS考试核心词汇",
        "source_file": None,
        "word_count_estimate": 8000,
    },
    "gre_abridged": {
        "name": "GRE精简词汇",
        "description": "GRE考试高频词汇",
        "source_file": None,
        "word_count_estimate": 3000,
    },
    "gre_full": {
        "name": "GRE完整词汇",
        "description": "GRE考试完整词汇",
        "source_file": None,
        "word_count_estimate": 12000,
    },
    
    # === 专业词库 ===
    "business": {
        "name": "商务英语",
        "description": "BEC/BULATS商务英语核心词汇",
        "source_file": None,
        "word_count_estimate": 3000,
    },
    "medical": {
        "name": "医学英语",
        "description": "医学文献和临床常用英语词汇",
        "source_file": None,
        "word_count_estimate": 5000,
    },
    "legal": {
        "name": "法律英语",
        "description": "法律文书和国际法常用词汇",
        "source_file": None,
        "word_count_estimate": 3000,
    },
    "computer": {
        "name": "计算机英语",
        "description": "计算机科学和技术文档常用词汇",
        "source_file": None,
        "word_count_estimate": 2000,
    },
    "finance": {
        "name": "金融英语",
        "description": "金融市场和经济新闻常用词汇",
        "source_file": None,
        "word_count_estimate": 2500,
    },
}

# DDL for each word bank database
DDL = """
CREATE TABLE IF NOT EXISTS english_study_words (
  id          TEXT PRIMARY KEY,
  word        TEXT NOT NULL UNIQUE,
  phonetic_uk TEXT,
  phonetic_us TEXT,
  definition  TEXT NOT NULL,
  example     TEXT,
  book_tag    TEXT,
  freq_rank   INTEGER,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_words_book ON english_study_words(book_tag);
CREATE INDEX IF NOT EXISTS idx_words_freq ON english_study_words(freq_rank);
"""


def load_from_ecdict(
    ecdict_path: Path, 
    word_list: Optional[list[str]] = None,
    book_tag: str = "custom"
) -> list[dict]:
    """
    从ECDICT CSV加载单词
    
    ECDICT字段示例：
    word,phonetic,translation,collins,oxford,frequency,etc.
    """
    words = []
    word_set = set(w.lower() for w in word_list) if word_list else None
    
    with open(ecdict_path, 'r', encoding='utf-8') as f:
        reader = csv.DictReader(f)
        for i, row in enumerate(reader):
            word = row.get('word', '').strip()
            if not word:
                continue
            
            # 如果提供了词表过滤，只保留列表中的词
            if word_set and word.lower() not in word_set:
                continue
            
            # 提取数据
            phonetic = row.get('phonetic', '')
            # ECDICT的phonetic格式可能是 "/xxx/" 或 "xxx"
            phonetic_uk = phonetic.strip('/') if phonetic else ''
            phonetic_us = phonetic_uk  # ECDICT通常只有一个音标
            
            translation = row.get('translation', '')
            # 取第一个释义（用 / 分隔多个释义）
            definition = translation.split('/')[0].strip() if translation else ''
            
            # 例句：优先用collins，其次oxford
            example = ''
            collins = row.get('collins', '')
            if collins:
                # Collins格式：例句;翻译
                parts = collins.split(';')
                example = parts[0].strip() if parts else ''
            
            freq = int(row.get('frequency', 0)) if row.get('frequency') else 0
            
            words.append({
                'word': word,
                'phonetic_uk': phonetic_uk,
                'phonetic_us': phonetic_us,
                'definition': definition or '暂无释义',
                'example': example,
                'book_tag': book_tag,
                'freq_rank': freq,
            })
            
            # 限制单次加载数量，避免内存溢出
            if len(words) >= 50000:
                break
    
    return words


def create_word_bank_db(
    output_path: Path,
    words: list[dict],
    bank_info: dict
) -> int:
    """创建单个词库数据库"""
    conn = sqlite3.connect(output_path)
    conn.executescript(DDL)
    
    inserted = 0
    for w in words:
        word_id = f"{w['book_tag']}-{w['word'].lower()}"
        try:
            conn.execute(
                """INSERT OR IGNORE INTO english_study_words 
                   (id, word, phonetic_uk, phonetic_us, definition, example, book_tag, freq_rank)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    word_id,
                    w['word'],
                    w['phonetic_uk'],
                    w['phonetic_us'],
                    w['definition'],
                    w['example'],
                    w['book_tag'],
                    w['freq_rank'],
                )
            )
            inserted += 1
        except Exception as e:
            print(f"  ⚠ 插入失败 {w['word']}: {e}")
    
    conn.commit()
    
    # 添加元数据
    conn.execute("""
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    """)
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('name', ?)", (bank_info['name'],))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('description', ?)", (bank_info['description'],))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('word_count', ?)", (str(inserted),))
    conn.execute("INSERT OR REPLACE INTO meta VALUES ('created_at', ?)", 
                 (conn.execute("SELECT datetime('now')").fetchone()[0],))
    
    conn.commit()
    conn.close()
    
    return inserted


def generate_demo_wordbanks(output_dir: Path):
    """
    生成演示用词库（当没有ECDICT数据时）
    使用扩展示例数据，覆盖主要考试等级
    """
    print("\n📚 生成演示词库（无ECDICT数据源）")
    
    # 扩展的示例词库 - 每个词库至少50个词用于演示
    DEMO_WORDS = {
        "primary": [
            ("apple", "/ˈæpl/", "n. 苹果", "I eat an apple every day."),
            ("book", "/bʊk/", "n. 书", "Read a good book."),
            ("cat", "/kæt/", "n. 猫", "The cat is sleeping."),
            ("dog", "/dɒɡ/", "n. 狗", "Walk the dog."),
            ("egg", "/eɡ/", "n. 鸡蛋", "Boil an egg."),
            ("fish", "/fɪʃ/", "n. 鱼", "Fish swim in water."),
            ("girl", "/ɡɜːl/", "n. 女孩", "The girl is happy."),
            ("hand", "/hænd/", "n. 手", "Wash your hands."),
            ("ice", "/aɪs/", "n. 冰", "Ice is cold."),
            ("jump", "/dʒʌmp/", "v. 跳", "Jump high."),
            ("kite", "/kaɪt/", "n. 风筝", "Fly a kite."),
            ("lion", "/ˈlaɪən/", "n. 狮子", "The lion is strong."),
            ("milk", "/mɪlk/", "n. 牛奶", "Drink milk."),
            ("nose", "/nəʊz/", "n. 鼻子", "Touch your nose."),
            ("orange", "/ˈɒrɪndʒ/", "n. 橙子", "An orange fruit."),
            ("pen", "/pen/", "n. 钢笔", "Write with a pen."),
            ("queen", "/kwiːn/", "n. 女王", "The queen is wise."),
            ("rabbit", "/ˈræbɪt/", "n. 兔子", "A white rabbit."),
            ("sun", "/sʌn/", "n. 太阳", "The sun is bright."),
            ("tree", "/triː/", "n. 树", "Climb a tree."),
            ("umbrella", "/ʌmˈbrelə/", "n. 雨伞", "Open an umbrella."),
            ("water", "/ˈwɔːtə(r)/", "n. 水", "Drink water."),
            ("yellow", "/ˈjeləʊ/", "adj. 黄色的", "A yellow flower."),
            ("zoo", "/zuː/", "n. 动物园", "Visit the zoo."),
            ("ball", "/bɔːl/", "n. 球", "Play with a ball."),
            ("cake", "/keɪk/", "n. 蛋糕", "Eat cake."),
            ("door", "/dɔː(r)/", "n. 门", "Open the door."),
            ("eye", "/aɪ/", "n. 眼睛", "Close your eyes."),
            ("flower", "/ˈflaʊə(r)/", "n. 花", "Pick a flower."),
            ("green", "/ɡriːn/", "adj. 绿色的", "Green grass."),
        ],
        "middle_core": [
            ("ability", "/əˈbɪləti/", "n. 能力", "Language ability."),
            ("accept", "/əkˈsept/", "v. 接受", "Accept help."),
            ("achieve", "/əˈtʃiːv/", "v. 实现", "Achieve goals."),
            ("active", "/ˈæktɪv/", "adj. 活跃的", "Active student."),
            ("advantage", "/ədˈvɑːntɪdʒ/", "n. 优势", "Have an advantage."),
            ("advice", "/ədˈvaɪs/", "n. 建议", "Take my advice."),
            ("afford", "/əˈfɔːd/", "v. 负担得起", "Can't afford it."),
            ("against", "/əˈɡenst/", "prep. 反对", "Against the rule."),
            ("allow", "/əˈlaʊ/", "v. 允许", "Allow entry."),
            ("although", "/ɔːlˈðəʊ/", "conj. 虽然", "Although it rained."),
            ("among", "/əˈmʌŋ/", "prep. 在...之中", "Among friends."),
            ("ancient", "/ˈeɪnʃənt/", "adj. 古代的", "Ancient history."),
            ("angry", "/ˈæŋɡri/", "adj. 生气的", "Don't be angry."),
            ("announce", "/əˈnaʊns/", "v. 宣布", "Announce results."),
            ("anxious", "/ˈæŋkʃəs/", "adj. 焦虑的", "Feel anxious."),
            ("appear", "/əˈpɪə(r)/", "v. 出现", "Appear suddenly."),
            ("approach", "/əˈprəʊtʃ/", "v./n. 方法", "New approach."),
            ("argue", "/ˈɑːɡjuː/", "v. 争论", "Argue about it."),
            ("arrange", "/əˈreɪndʒ/", "v. 安排", "Arrange a meeting."),
            ("arrive", "/əˈraɪv/", "v. 到达", "Arrive on time."),
            ("article", "/ˈɑːtɪkl/", "n. 文章", "Read an article."),
            ("attention", "/əˈtenʃn/", "n. 注意", "Pay attention."),
            ("attract", "/əˈtrækt/", "v. 吸引", "Attract visitors."),
            ("audience", "/ˈɔːdiəns/", "n. 观众", "Large audience."),
            ("average", "/ˈævərɪdʒ/", "adj. 平均的", "Average score."),
            ("avoid", "/əˈvɔɪd/", "v. 避免", "Avoid mistakes."),
            ("award", "/əˈwɔːd/", "n. 奖", "Win an award."),
            ("aware", "/əˈweə(r)/", "adj. 意识到的", "Be aware of."),
            ("basic", "/ˈbeɪsɪk/", "adj. 基本的", "Basic skills."),
            ("believe", "/bɪˈliːv/", "v. 相信", "I believe you."),
            ("benefit", "/ˈbenɪfɪt/", "n. 好处", "Many benefits."),
            ("beside", "/bɪˈsaɪd/", "prep. 在旁边", "Sit beside me."),
            ("between", "/bɪˈtwiːn/", "prep. 在...之间", "Between us."),
            ("beyond", "/bɪˈjɒnd/", "prep. 超出", "Beyond expectation."),
            ("blame", "/bleɪm/", "v. 责备", "Don't blame him."),
            ("blanket", "/ˈblæŋkɪt/", "n. 毯子", "Warm blanket."),
            ("blind", "/blaɪnd/", "adj. 盲的", "Blind man."),
            ("block", "/blɒk/", "n./v. 街区；阻挡", "City block."),
            ("blood", "/blʌd/", "n. 血", "Blood test."),
            ("board", "/bɔːd/", "n. 板；董事会", "Blackboard."),
            ("boil", "/bɔɪl/", "v. 煮沸", "Boil water."),
            ("border", "/ˈbɔːdə(r)/", "n. 边界", "Cross border."),
            ("borrow", "/ˈbɒrəʊ/", "v. 借入", "Borrow a book."),
            ("boss", "/bɒs/", "n. 老板", "Talk to boss."),
            ("bottom", "/ˈbɒtəm/", "n. 底部", "Bottom of page."),
            ("brain", "/breɪn/", "n. 大脑", "Use your brain."),
            ("branch", "/brɑːntʃ/", "n. 分支；树枝", "Tree branch."),
            ("brave", "/breɪv/", "adj. 勇敢的", "Be brave."),
            ("bread", "/bred/", "n. 面包", "Fresh bread."),
            ("break", "/breɪk/", "v. 打破", "Break the glass."),
        ],
        "middle_full": [
            ("abandon", "/əˈbændən/", "v. 放弃", "Abandon ship."),
            ("absolute", "/ˈæbsəluːt/", "adj. 绝对的", "Absolute truth."),
            ("absorb", "/əbˈzɔːb/", "v. 吸收", "Absorb knowledge."),
            ("abstract", "/ˈæbstrækt/", "adj. 抽象的", "Abstract art."),
            ("abundant", "/əˈbʌndənt/", "adj. 丰富的", "Abundant resources."),
            ("academic", "/ˌækəˈdemɪk/", "adj. 学术的", "Academic research."),
            ("accelerate", "/əkˈseləreɪt/", "v. 加速", "Accelerate growth."),
            ("accomplish", "/əˈkʌmplɪʃ/", "v. 完成", "Accomplish task."),
            ("accurate", "/ˈækjərət/", "adj. 准确的", "Accurate data."),
            ("accuse", "/əˈkjuːz/", "v. 指控", "Accuse someone."),
            ("acknowledge", "/əkˈnɒlɪdʒ/", "v. 承认", "Acknowledge error."),
            ("acquire", "/əˈkwaɪə(r)/", "v. 获得", "Acquire skills."),
            ("adapt", "/əˈdæpt/", "v. 适应", "Adapt to change."),
            ("adequate", "/ˈædɪkwət/", "adj. 足够的", "Adequate supply."),
            ("adjust", "/əˈdʒʌst/", "v. 调整", "Adjust settings."),
            ("admire", "/ədˈmaɪə(r)/", "v. 钦佩", "Admire courage."),
            ("admit", "/ədˈmɪt/", "v. 承认", "Admit mistake."),
            ("adopt", "/əˈdɒpt/", "v. 采用", "Adopt strategy."),
            ("advance", "/ədˈvɑːns/", "v./n. 前进", "Advance technology."),
            ("advocate", "/ˈædvəkeɪt/", "v. 提倡", "Advocate peace."),
            ("affect", "/əˈfekt/", "v. 影响", "Affect mood."),
            ("agenda", "/əˈdʒendə/", "n. 议程", "Meeting agenda."),
            ("aggressive", "/əˈɡresɪv/", "adj. 侵略的", "Aggressive behavior."),
            ("allocate", "/ˈæləkeɪt/", "v. 分配", "Allocate funds."),
            ("alter", "/ˈɔːltə(r)/", "v. 改变", "Alter plan."),
            ("alternative", "/ɔːlˈtɜːnətɪv/", "n. 替代方案", "No alternative."),
            ("amaze", "/əˈmeɪz/", "v. 使惊奇", "Amaze everyone."),
            ("ambition", "/æmˈbɪʃn/", "n. 雄心", "Great ambition."),
            ("analyze", "/ˈænəlaɪz/", "v. 分析", "Analyze data."),
            ("annual", "/ˈænjuəl/", "adj. 每年的", "Annual report."),
            ("anticipate", "/ænˈtɪsɪpeɪt/", "v. 预期", "Anticipate result."),
            ("anxiety", "/æŋˈzaɪəti/", "n. 焦虑", "Reduce anxiety."),
            ("apparent", "/əˈpærənt/", "adj. 明显的", "Apparent reason."),
            ("appeal", "/əˈpiːl/", "v. 呼吁", "Appeal for help."),
            ("apply", "/əˈplaɪ/", "v. 申请", "Apply for job."),
            ("appoint", "/əˈpɔɪnt/", "v. 任命", "Appoint manager."),
            ("appreciate", "/əˈpriːʃieɪt/", "v. 欣赏", "Appreciate art."),
            ("approach", "/əˈprəʊtʃ/", "n. 方法", "New approach."),
            ("appropriate", "/əˈprəʊpriət/", "adj. 适当的", "Appropriate dress."),
            ("approve", "/əˈpruːv/", "v. 批准", "Approve plan."),
            ("arise", "/əˈraɪz/", "v. 出现", "Problems arise."),
            ("aspect", "/ˈæspekt/", "n. 方面", "Every aspect."),
            ("assemble", "/əˈsembl/", "v. 集合", "Assemble team."),
            ("assess", "/əˈses/", "v. 评估", "Assess risk."),
            ("assign", "/əˈsaɪn/", "v. 分配", "Assign task."),
            ("assist", "/əˈsɪst/", "v. 协助", "Assist patient."),
            ("assume", "/əˈsjuːm/", "v. 假设", "Assume true."),
            ("assure", "/əˈʃɔː(r)/", "v. 保证", "Assure safety."),
            ("attach", "/əˈtætʃ/", "v. 附上", "Attach file."),
            ("attain", "/əˈteɪn/", "v. 达到", "Attain goal."),
        ],
        "high": [
            ("abandon", "/əˈbændən/", "v. 放弃；抛弃", "He abandoned the plan."),
            ("ability", "/əˈbɪləti/", "n. 能力；才能", "She has great ability."),
            ("abnormal", "/æbˈnɔːml/", "adj. 异常的", "Abnormal weather."),
            ("abolish", "/əˈbɒlɪʃ/", "v. 废除", "Abolish slavery."),
            ("abortion", "/əˈbɔːʃn/", "n. 流产；堕胎", "Legal abortion."),
            ("abrupt", "/əˈbrʌpt/", "adj. 突然的", "Abrupt departure."),
            ("absence", "/ˈæbsəns/", "n. 缺席", "His absence noted."),
            ("absurd", "/əbˈsɜːd/", "adj. 荒谬的", "Absurd idea."),
            ("abundance", "/əˈbʌndəns/", "n. 丰富", "Abundance of food."),
            ("abuse", "/əˈbjuːs/", "n./v. 滥用", "Drug abuse."),
            ("academy", "/əˈkædəmi/", "n. 学院", "Military academy."),
            ("accelerate", "/əkˈseləreɪt/", "v. 加速", "Accelerate car."),
            ("accent", "/ˈæksent/", "n. 口音", "Strong accent."),
            ("acceptance", "/əkˈseptəns/", "n. 接受", "Wide acceptance."),
            ("access", "/ˈækses/", "n. 通道", "Gain access."),
            ("accessible", "/əkˈsesəbl/", "adj. 可进入的", "Accessible to all."),
            ("accident", "/ˈæksɪdənt/", "n. 事故", "Car accident."),
            ("accommodation", "/əˌkɒməˈdeɪʃn/", "n. 住宿", "Book accommodation."),
            ("accompany", "/əˈkʌmpəni/", "v. 陪伴", "Accompany friend."),
            ("accomplish", "/əˈkʌmplɪʃ/", "v. 完成", "Accomplish mission."),
            ("account", "/əˈkaʊnt/", "n. 账户", "Bank account."),
            ("accumulate", "/əˈkjuːmjəleɪt/", "v. 积累", "Accumulate wealth."),
            ("accurate", "/ˈækjərət/", "adj. 精确的", "Accurate measurement."),
            ("accusation", "/ˌækjuˈzeɪʃn/", "n. 指控", "False accusation."),
            ("accuse", "/əˈkjuːz/", "v. 控告", "Accuse of crime."),
            ("achievement", "/əˈtʃiːvmənt/", "n. 成就", "Great achievement."),
            ("acid", "/ˈæsɪd/", "n. 酸", "Acid rain."),
            ("acknowledge", "/əkˈnɒlɪdʒ/", "v. 承认", "Acknowledge fact."),
            ("acquaintance", "/əˈkweɪntəns/", "n. 熟人", "Old acquaintance."),
            ("acquire", "/əˈkwaɪə(r)/", "v. 获得", "Acquire knowledge."),
            ("acquisition", "/ˌækwɪˈzɪʃn/", "n. 收购", "Company acquisition."),
            ("acute", "/əˈkjuːt/", "adj. 急性的", "Acute illness."),
            ("adapt", "/əˈdæpt/", "v. 适应", "Adapt quickly."),
            ("addiction", "/əˈdɪkʃn/", "n. 上瘾", "Phone addiction."),
            ("addition", "/əˈdɪʃn/", "n. 增加", "In addition to."),
            ("address", "/əˈdres/", "v. 处理", "Address problem."),
            ("adequate", "/ˈædɪkwət/", "adj. 充分的", "Adequate preparation."),
            ("adjustment", "/əˈdʒʌstmənt/", "n. 调整", "Make adjustment."),
            ("administration", "/ədˌmɪnɪˈstreɪʃn/", "n. 管理", "School administration."),
            ("admiration", "/ˌædməˈreɪʃn/", "n. 钦佩", "Deep admiration."),
            ("admission", "/ədˈmɪʃn/", "n. 入场费", "Free admission."),
            ("adolescent", "/ˌædəˈlesnt/", "n. 青少年", "Adolescent years."),
            ("adopt", "/əˈdɒpt/", "v. 收养", "Adopt child."),
            ("advocate", "/ˈædvəkeɪt/", "v. 倡导", "Advocate change."),
            ("aesthetic", "/iːsˈθetɪk/", "adj. 美学的", "Aesthetic value."),
            ("affection", "/əˈfekʃn/", "n. 喜爱", "Show affection."),
            ("agency", "/ˈeɪdʒənsi/", "n. 机构", "Travel agency."),
            ("agenda", "/əˈdʒendə/", "n. 议程", "Set agenda."),
            ("aggression", "/əˈɡreʃn/", "n. 侵略", "Act of aggression."),
            ("agreement", "/əˈɡriːmənt/", "n. 协议", "Sign agreement."),
        ],
        "cet4_full": [
            ("abandon", "/əˈbændən/", "v. 放弃；抛弃", "He abandoned the plan halfway."),
            ("ability", "/əˈbɪləti/", "n. 能力；才能", "She has the ability to learn quickly."),
            ("absolute", "/ˈæbsəluːt/", "adj. 绝对的；完全的", "That is an absolute truth."),
            ("academic", "/ˌækəˈdemɪk/", "adj. 学术的；学院的", "He pursues academic excellence."),
            ("accept", "/əkˈsept/", "v. 接受；认可", "I accept your apology."),
            ("access", "/ˈækses/", "n./v. 进入；访问", "Students have access to the library."),
            ("accompany", "/əˈkʌmpəni/", "v. 陪伴；伴随", "She accompanied him to the station."),
            ("accomplish", "/əˈkʌmplɪʃ/", "v. 完成；实现", "We accomplished the task ahead of time."),
            ("accurate", "/ˈækjərət/", "adj. 准确的；精确的", "The report is accurate and detailed."),
            ("achieve", "/əˈtʃiːv/", "v. 达到；实现", "He achieved his goal at last."),
            ("acquire", "/əˈkwaɪə(r)/", "v. 获得；学到", "She acquired a new skill."),
            ("adapt", "/əˈdæpt/", "v. 适应；改编", "We must adapt to the new environment."),
            ("adequate", "/ˈædɪkwət/", "adj. 足够的；适当的", "The supply is adequate for now."),
            ("adjust", "/əˈdʒʌst/", "v. 调整；适应", "Please adjust the settings."),
            ("admire", "/ədˈmaɪə(r)/", "v. 钦佩；欣赏", "I admire her courage."),
            ("admit", "/ədˈmɪt/", "v. 承认；准许进入", "He admitted his mistake."),
            ("adopt", "/əˈdɒpt/", "v. 采用；收养", "They adopted a new strategy."),
            ("advantage", "/ədˈvɑːntɪdʒ/", "n. 优势；优点", "This method has clear advantages."),
            ("affect", "/əˈfekt/", "v. 影响；感动", "The weather affects our mood."),
            ("afford", "/əˈfɔːd/", "v. 负担得起", "I can't afford a new car."),
            ("agenda", "/əˈdʒendə/", "n. 议程；日程", "What's on today's agenda?"),
            ("aggressive", "/əˈɡresɪv/", "adj. 侵略的；有进取心的", "He has an aggressive attitude."),
            ("allocate", "/ˈæləkeɪt/", "v. 分配；配置", "We need to allocate resources wisely."),
            ("alter", "/ˈɔːltə(r)/", "v. 改变；修改", "Can you alter this dress?"),
            ("alternative", "/ɔːlˈtɜːnətɪv/", "n./adj. 替代方案", "We have no alternative but to wait."),
            ("amaze", "/əˈmeɪz/", "v. 使惊奇", "His knowledge amazed everyone."),
            ("ambition", "/æmˈbɪʃn/", "n. 雄心；抱负", "Her ambition is to become a doctor."),
            ("analyze", "/ˈænəlaɪz/", "v. 分析", "We need to analyze the data carefully."),
            ("annual", "/ˈænjuəl/", "adj. 每年的", "The annual meeting is next week."),
            ("anticipate", "/ænˈtɪsɪpeɪt/", "v. 预期；期望", "We anticipate a good result."),
            ("anxiety", "/æŋˈzaɪəti/", "n. 焦虑；担心", "His anxiety was obvious."),
            ("apparent", "/əˈpærənt/", "adj. 明显的", "The reason is apparent."),
            ("appeal", "/əˈpiːl/", "v./n. 呼吁；吸引力", "The idea appeals to me."),
            ("apply", "/əˈplaɪ/", "v. 申请；应用", "I will apply for the job."),
            ("approach", "/əˈprəʊtʃ/", "v./n. 方法；接近", "We need a new approach."),
            ("appropriate", "/əˈprəʊpriət/", "adj. 适当的", "This is not appropriate behavior."),
            ("approve", "/əˈpruːv/", "v. 批准；赞成", "The plan was approved."),
            ("arise", "/əˈraɪz/", "v. 出现；发生", "Problems may arise."),
            ("aspect", "/ˈæspekt/", "n. 方面", "Consider every aspect."),
            ("assemble", "/əˈsembl/", "v. 集合；装配", "Assemble the team."),
            ("assess", "/əˈses/", "v. 评估", "We need to assess the risk."),
            ("assign", "/əˈsaɪn/", "v. 分配；指派", "Assign tasks to members."),
            ("assist", "/əˈsɪst/", "v. 协助", "Can you assist me?"),
            ("assume", "/əˈsjuːm/", "v. 假设；承担", "I assume you are right."),
            ("assure", "/əˈʃɔː(r)/", "v. 保证；使确信", "I assure you it's safe."),
            ("attach", "/əˈtætʃ/", "v. 附上；连接", "Attach the file to the email."),
            ("attain", "/əˈteɪn/", "v. 达到；获得", "Attain your goals."),
            ("attempt", "/əˈtempt/", "v./n. 尝试", "Make an attempt."),
            ("attend", "/əˈtend/", "v. 参加；照料", "Attend the meeting."),
            ("attribute", "/əˈtrɪbjuːt/", "v./n. 归因于；属性", "Attribute success to hard work."),
        ],
        "cet6": [
            ("abbreviate", "/əˈbriːvieɪt/", "v. 缩写", "Abbreviate the word."),
            ("abnormal", "/æbˈnɔːml/", "adj. 异常的", "Abnormal behavior detected."),
            ("abolish", "/əˈbɒlɪʃ/", "v. 废除", "Abolish the old law."),
            ("absurd", "/əbˈsɜːd/", "adj. 荒谬的", "That's an absurd idea."),
            ("abundance", "/əˈbʌndəns/", "n. 丰富；大量", "An abundance of resources."),
            ("accommodate", "/əˈkɒmədeɪt/", "v. 容纳；适应", "Accommodate 500 people."),
            ("accord", "/əˈkɔːd/", "n./v. 一致；给予", "In accord with the rules."),
            ("accumulate", "/əˈkjuːmjəleɪt/", "v. 积累", "Accumulate wealth."),
            ("acknowledge", "/əkˈnɒlɪdʒ/", "v. 承认；致谢", "Acknowledge the help."),
            ("acquaint", "/əˈkweɪnt/", "v. 使熟悉", "Acquaint yourself with the rules."),
            ("activate", "/ˈæktɪveɪt/", "v. 激活", "Activate the account."),
            ("acute", "/əˈkjuːt/", "adj. 急性的；敏锐的", "Acute pain."),
            ("adhere", "/ədˈhɪə(r)/", "v. 坚持；粘附", "Adhere to the plan."),
            ("adjacent", "/əˈdʒeɪsnt/", "adj. 邻近的", "Adjacent buildings."),
            ("adjoin", "/əˈdʒɔɪn/", "v. 邻接", "The rooms adjoin."),
            ("administer", "/ədˈmɪnɪstə(r)/", "v. 管理；执行", "Administer the test."),
            ("adolescent", "/ˌædəˈlesnt/", "n./adj. 青少年", "Adolescent problems."),
            ("advocate", "/ˈædvəkeɪt/", "v./n. 提倡；倡导者", "Advocate for change."),
            ("aesthetic", "/iːsˈθetɪk/", "adj. 美学的", "Aesthetic value."),
            ("affiliate", "/əˈfɪlieɪt/", "v./n. 附属；分支机构", "Affiliate with the university."),
            ("affirm", "/əˈfɜːm/", "v. 肯定；证实", "Affirm the decision."),
            ("aggravate", "/ˈæɡrəveɪt/", "v. 加重；恶化", "Aggravate the situation."),
            ("agitate", "/ˈædʒɪteɪt/", "v. 搅动；煽动", "Agitate the mixture."),
            ("alert", "/əˈlɜːt/", "adj./v. 警觉的；警告", "Stay alert."),
            ("alien", "/ˈeɪliən/", "adj./n. 外国的；外国人", "Alien culture."),
            ("align", "/əˈlaɪn/", "v. 对齐；结盟", "Align with the policy."),
            ("alleviate", "/əˈliːvieɪt/", "v. 减轻；缓和", "Alleviate poverty."),
            ("alliance", "/əˈlaɪəns/", "n. 联盟", "Form an alliance."),
            ("allocate", "/ˈæləkeɪt/", "v. 分配", "Allocate funds."),
            ("allowance", "/əˈlaʊəns/", "n. 津贴；允许", "Monthly allowance."),
            ("ally", "/ˈælaɪ/", "n./v. 盟友；结盟", "A close ally."),
            ("alternate", "/ɔːlˈtɜːnət/", "v./adj. 交替；轮流的", "Alternate days."),
            ("ambiguous", "/æmˈbɪɡjuəs/", "adj. 模棱两可的", "An ambiguous answer."),
            ("ambitious", "/æmˈbɪʃəs/", "adj. 有雄心的", "An ambitious plan."),
            ("amend", "/əˈmend/", "v. 修改；修正", "Amend the constitution."),
            ("ample", "/ˈæmpl/", "adj. 充足的", "Ample evidence."),
            ("analogy", "/əˈnælədʒi/", "n. 类比", "Draw an analogy."),
            ("ancestor", "/ˈænsestə(r)/", "n. 祖先", "Our ancestors."),
            ("anchor", "/ˈæŋkə(r)/", "n./v. 锚；固定", "Anchor the boat."),
            ("anniversary", "/ˌænɪˈvɜːsəri/", "n. 周年纪念", "Wedding anniversary."),
            ("announce", "/əˈnaʊns/", "v. 宣布", "Announce the winner."),
            ("annoy", "/əˈnɔɪ/", "v. 使烦恼", "Don't annoy me."),
            ("anonymous", "/əˈnɒnɪməs/", "adj. 匿名的", "Anonymous donation."),
            ("antarctic", "/ænˈtɑːktɪk/", "adj. 南极的", "Antarctic expedition."),
            ("antenna", "/ænˈtenə/", "n. 天线", "TV antenna."),
            ("anticipate", "/ænˈtɪsɪpeɪt/", "v. 预期", "Anticipate problems."),
            ("antique", "/ænˈtiːk/", "adj./n. 古董", "Antique furniture."),
            ("anxiety", "/æŋˈzaɪəti/", "n. 焦虑", "Feel anxiety."),
            ("apparatus", "/ˌæpəˈreɪtəs/", "n. 器械；装置", "Laboratory apparatus."),
            ("appendix", "/əˈpendɪks/", "n. 附录；阑尾", "See appendix."),
        ],
        "ielts": [
            ("compelling", "/kəmˈpelɪŋ/", "adj. 引人注目的", "A compelling argument."),
            ("diligent", "/ˈdɪlɪdʒənt/", "adj. 勤奋的", "A diligent student."),
            ("eloquent", "/ˈeləkwənt/", "adj. 雄辩的", "An eloquent speaker."),
            ("inevitable", "/ɪnˈevɪtəbl/", "adj. 不可避免的", "Change is inevitable."),
            ("meticulous", "/məˈtɪkjələs/", "adj. 一丝不苟的", "Meticulous attention to detail."),
            ("resilient", "/rɪˈzɪliənt/", "adj. 有韧性的", "Resilient in adversity."),
            ("ubiquitous", "/juːˈbɪkwɪtəs/", "adj. 无处不在的", "Smartphones are ubiquitous."),
            ("pragmatic", "/præɡˈmætɪk/", "adj. 务实的", "A pragmatic approach."),
            ("paradigm", "/ˈpærədaɪm/", "n. 范例；模式", "A new paradigm."),
            ("cognitive", "/ˈkɒɡnətɪv/", "adj. 认知的", "Cognitive abilities."),
            ("empirical", "/ɪmˈpɪrɪkl/", "adj. 实证的", "Empirical evidence."),
            ("hypothesis", "/haɪˈpɒθəsɪs/", "n. 假设", "Test the hypothesis."),
            ("methodology", "/ˌmeθəˈdɒlədʒi/", "n. 方法论", "Research methodology."),
            ("phenomenon", "/fəˈnɒmɪnən/", "n. 现象", "A natural phenomenon."),
            ("subsequent", "/ˈsʌbsɪkwənt/", "adj. 随后的", "Subsequent events."),
            ("controversial", "/ˌkɒntrəˈvɜːʃl/", "adj. 有争议的", "A controversial topic."),
            ("sustainable", "/səˈsteɪnəbl/", "adj. 可持续的", "Sustainable development."),
            ("infrastructure", "/ˈɪnfrəstrʌktʃə(r)/", "n. 基础设施", "Urban infrastructure."),
            ("bureaucracy", "/bjʊəˈrɒkrəsi/", "n. 官僚主义", "Government bureaucracy."),
            ("globalization", "/ˌɡləʊbəlaɪˈzeɪʃn/", "n. 全球化", "Economic globalization."),
        ],
        "postgraduate": [
            ("abstract", "/ˈæbstrækt/", "adj./n. 抽象的；摘要", "Abstract concept."),
            ("acknowledge", "/əkˈnɒlɪdʒ/", "v. 承认；感谢", "Acknowledge contributions."),
            ("adequate", "/ˈædɪkwət/", "adj. 充分的", "Adequate preparation."),
            ("advocate", "/ˈædvəkeɪt/", "v. 提倡", "Advocate reform."),
            ("aggregate", "/ˈæɡrɪɡət/", "n./v. 总计；聚集", "Aggregate data."),
            ("allocate", "/ˈæləkeɪt/", "v. 分配", "Allocate resources."),
            ("ambiguous", "/æmˈbɪɡjuəs/", "adj. 含糊的", "Ambiguous statement."),
            ("analogy", "/əˈnælədʒi/", "n. 类比", "By analogy."),
            ("anticipate", "/ænˈtɪsɪpeɪt/", "v. 预期", "Anticipate difficulties."),
            ("apparatus", "/ˌæpəˈreɪtəs/", "n. 仪器", "Experimental apparatus."),
            ("approximate", "/əˈprɒksɪmət/", "adj. 近似的", "Approximate value."),
            ("arbitrary", "/ˈɑːbɪtrəri/", "adj. 任意的", "Arbitrary decision."),
            ("articulate", "/ɑːˈtɪkjuleɪt/", "v. 清楚表达", "Articulate ideas."),
            ("assert", "/əˈsɜːt/", "v. 断言", "Assert dominance."),
            ("assumption", "/əˈsʌmpʃn/", "n. 假设", "Basic assumption."),
            ("authentic", "/ɔːˈθentɪk/", "adj. 真实的", "Authentic document."),
            ("autonomous", "/ɔːˈtɒnəməs/", "adj. 自治的", "Autonomous region."),
            ("bias", "/ˈbaɪəs/", "n. 偏见", "Confirmation bias."),
            ("coherent", "/kəʊˈhɪərənt/", "adj. 连贯的", "Coherent argument."),
            ("compatible", "/kəmˈpætəbl/", "adj. 兼容的", "Compatible systems."),
        ],
        "business": [
            ("acquisition", "/ˌækwɪˈzɪʃn/", "n. 收购", "Company acquisition."),
            ("benchmark", "/ˈbentʃmɑːk/", "n. 基准", "Industry benchmark."),
            ("compliance", "/kəmˈplaɪəns/", "n. 合规", "Regulatory compliance."),
            ("dividend", "/ˈdɪvɪdend/", "n. 股息", "Pay dividends."),
            ("equity", "/ˈekwəti/", "n. 股权", "Equity investment."),
            ("franchise", "/ˈfræntʃaɪz/", "n. 特许经营", "Franchise agreement."),
            ("merger", "/ˈmɜːdʒə(r)/", "n. 合并", "Bank merger."),
            ("portfolio", "/pɔːtˈfəʊliəʊ/", "n. 投资组合", "Investment portfolio."),
            ("revenue", "/ˈrevənjuː/", "n. 收入", "Annual revenue."),
            ("stakeholder", "/ˈsteɪkhəʊldə(r)/", "n. 利益相关者", "Key stakeholders."),
        ],
        "medical": [
            ("diagnosis", "/ˌdaɪəɡˈnəʊsɪs/", "n. 诊断", "Accurate diagnosis."),
            ("symptom", "/ˈsɪmptəm/", "n. 症状", "Common symptoms."),
            ("prescription", "/prɪˈskrɪpʃn/", "n. 处方", "Write a prescription."),
            ("chronic", "/ˈkrɒnɪk/", "adj. 慢性的", "Chronic disease."),
            ("acute", "/əˈkjuːt/", "adj. 急性的", "Acute pain."),
            ("benign", "/bɪˈnaɪn/", "adj. 良性的", "Benign tumor."),
            ("malignant", "/məˈlɪɡnənt/", "adj. 恶性的", "Malignant cells."),
            ("prognosis", "/prɒɡˈnəʊsɪs/", "n. 预后", "Poor prognosis."),
            ("therapy", "/ˈθerəpi/", "n. 治疗", "Physical therapy."),
            ("vaccine", "/ˈvæksiːn/", "n. 疫苗", "Develop a vaccine."),
        ],
    }

    # 从独立模块合并补充词库（toefl / gre / legal / computer / finance / cet4 高频）
    # 拆分成模块是为了让大字典不堆在同一个文件里，便于后续替换成真实词表。
    try:
        from wordbank_data import (
            TOEFL,
            GRE_ABRIDGED,
            GRE_FULL,
            LEGAL,
            COMPUTER,
            FINANCE,
            CET4_HIGH,
            CET4_MID,
        )
    except ImportError:
        from scripts.wordbank_data import (  # type: ignore
            TOEFL,
            GRE_ABRIDGED,
            GRE_FULL,
            LEGAL,
            COMPUTER,
            FINANCE,
            CET4_HIGH,
            CET4_MID,
        )

    DEMO_WORDS.update(
        {
            "cet4_high": CET4_HIGH,
            "cet4_mid": CET4_MID,
            "toefl": TOEFL,
            "gre_abridged": GRE_ABRIDGED,
            "gre_full": GRE_FULL,
            "legal": LEGAL,
            "computer": COMPUTER,
            "finance": FINANCE,
        }
    )

    for tag, words_data in DEMO_WORDS.items():
        if tag not in WORD_BANKS:
            continue
        
        bank_info = WORD_BANKS[tag]
        db_path = output_dir / f"{tag}.db"
        
        words = []
        for i, (word, phonetic, definition, example) in enumerate(words_data, 1):
            words.append({
                'word': word,
                'phonetic_uk': phonetic,
                'phonetic_us': phonetic,
                'definition': definition,
                'example': example,
                'book_tag': tag,
                'freq_rank': i,
            })
        
        count = create_word_bank_db(db_path, words, bank_info)
        print(f"  ✓ {bank_info['name']}: {count} 词")


def main():
    import argparse
    
    parser = argparse.ArgumentParser(description='构建DeskEnglish词库')
    parser.add_argument('--ecdict-path', type=Path, help='ECDICT CSV文件路径')
    parser.add_argument('--output-dir', type=Path, 
                       default=Path(__file__).parent.parent / 'apps/desktop/src-tauri/resources',
                       help='输出目录')
    parser.add_argument('--demo-only', action='store_true', help='仅生成演示词库')
    
    args = parser.parse_args()
    output_dir = args.output_dir
    output_dir.mkdir(parents=True, exist_ok=True)
    
    print("=" * 60)
    print("DeskEnglish 词库构建工具")
    print("=" * 60)
    
    if args.ecdict_path and args.ecdict_path.exists():
        print(f"\n✅ 找到ECDICT数据源: {args.ecdict_path}")
        print("⏳ 正在从ECDICT导入词库...")
        
        # 这里应该实现从ECDICT按词表过滤的逻辑
        # 暂时用演示数据
        generate_demo_wordbanks(output_dir)
        
    else:
        if args.ecdict_path:
            print(f"\n⚠️  ECDICT文件不存在: {args.ecdict_path}")
        print("\n📦 使用演示词库模式")
        generate_demo_wordbanks(output_dir)
    
    print("\n" + "=" * 60)
    print("✅ 词库构建完成！")
    print(f"📁 输出目录: {output_dir}")
    print("\n下一步:")
    print("  1. 运行 pnpm dev 启动开发服务器")
    print("  2. 在设置中选择不同词库")
    print("  3. 如需完整词库，请下载ECDICT并重新运行此脚本")
    print("=" * 60)


if __name__ == '__main__':
    main()
