"""Public audience metadata derived from the notice itself."""

import re
from unicodedata import normalize

SCOPES = ('school', 'college', 'restricted', 'unknown')
ROLES = {
    'undergrad': re.compile(r'本科生|本科学生|本科(?:一|二|三|四)年级|大[一二三四]'),
    'master': re.compile(r'硕士(?:研究生)?|研[一二三]'),
    'phd': re.compile(r'博士(?!后)|博[一二三四五]'),
    'preparatory': re.compile(r'预科生|预科学生'),
    'faculty': re.compile(r'教职工|(?<!指导)(?<!带队)教师|在职老师'),
}
CAMPUSES = {'beibei': '北碚校区', 'rongchang': '荣昌校区'}
GRADE = re.compile(r'20[0-9]{2}\Z')
GRADE_GROUP = re.compile(r'20\d{2}(?:\s*级?\s*[、,和及至到—–~\-]\s*20\d{2})*\s*级')
GRADE_RANGE = re.compile(r'\s*级?\s*[至到—–~\-]\s*')
OPEN_COHORT = re.compile(r'20\d{2}\s*[级年]?\s*(?:及|或|和)?\s*(?:以[前后上下]|之[前后]|起|至今)')
ENROLLMENT_YEAR = re.compile(r'(20\d{2})年(?:入学|入校)|(?:入学|入校)(?:年份|年度)?(?:为|[:：])?\s*(20\d{2})')
# Keep punctuation used in compact cohort lists such as “2023,2024,2025级”.
CLAUSE_SEPARATOR = re.compile(r'[。；;！？!?\n]|,(?!\s*20\d{2})')
AUDIENCE_CUE = re.compile(
    r'仅限|只限|限于|仅面向|面向|对象|资格|受众|申请人|报名者|参加者|可报名|均可参加'
    r'|招募|招聘|招收|组织|选拔'
)
SUPPORTING_ROLE = re.compile(r'(?:指导|带队)(?:教师|老师)|教师教育学院|本科生院|研究生院|(?:硕士|博士)?(?:研究生)?导师|评委|监考')
PRESENTER_DETAIL = re.compile(r'(?:主讲人|报告人|分享嘉宾)\s*[:：为]|担任主讲|负责指导|由[^。]*(?:主讲|主持|介绍)')
INELIGIBLE = re.compile(r'不得报名|不可报名|不能报名|不得参加|不接受|不接收|不面向|不对[^。]*开放|谢绝')
COLLEGE_AUDIENCE = r'本(?:学院|院|系)(?:的)?(?:师生|教职工|学生|本科生|研究生|硕士|博士|20\d{2}级)'
COLLEGE_ONLY = re.compile(r'(?:仅限|只限|限于|仅面向|仅接受|限|仅|只)\s*' + COLLEGE_AUDIENCE)
COLLEGE_MEMBERS_ONLY = re.compile(r'(?:仅限|只限|限于|仅面向)本(?:院|学院|系)(?:的)?')
OTHER_COLLEGE = r'(?:非本(?:学院|院|系)|本(?:学院|院|系)(?:外|以外)|外学院|外院|外系|其他学院|其他院系)'
COLLEGE_EXCLUSION = re.compile(
    OTHER_COLLEGE + r'[^。！？；;\n]{0,20}(?:不(?:得|能|可)(?:报名|参加|申请)|不符合|不(?:接受|接收))'
    r'|(?:不(?:接受|接收|面向|对)|谢绝)' + OTHER_COLLEGE
)
RESTRICTION = re.compile(r'仅限|只限|限于|仅面向|限本|仅接受')
MODEL_ROLE_ALIASES = {
    'undergrad': re.compile(r'本科(?!生院|教育|招生)'),
    'master': re.compile(r'硕士生|硕士阶段'),
    'phd': re.compile(r'博士生|博士阶段'),
    'preparatory': re.compile(r'预科(?!教育)'),
    'faculty': re.compile(r'在岗(?:教师|老师)|专任教师'),
}
MODEL_CAMPUS_ALIASES = {
    'beibei': re.compile(r'北碚(?:同学|学生|师生)'),
    'rongchang': re.compile(r'荣昌(?:同学|学生|师生)'),
}
SCHOOL_WIDE = re.compile(
    r'全校(?:各院系)?(?:全体|所有|在校|各学院|各专业|20\d{2}级|全日制)*'
    r'(?:师生|学生|同学|本科生|本科学生|研究生|硕士|博士|教职工|教师|均可|公开|开放|范围)'
    r'|(?:面向|欢迎)(?:全校|各学院|各院系)'
    r'|(?:面向|欢迎)(?:我校|西南大学)(?:全体|所有|在校)?'
    r'(?:师生|学生|同学|本科生|研究生|硕士|博士|教职工)'
    r'|(?:全校|各学院|各院系)(?:师生|学生|本科生|研究生|硕士研究生|博士研究生|教职工)?(?:均可|皆可|可)(?:报名|参加|申请|参与)'
    r'|全校(?:有兴趣|感兴趣|有意愿|有意向)的?(?:同学|学生|师生)'
    r'|不限(?:学院|院系)|不限制(?:学院|院系)|跨(?:学院|院系)(?:报名|参加|选课|申请)'
    r'|校内(?:任何|各|所有)专业的?(?:同学|学生|本科生)'
)
VENUE_DETAIL = re.compile(r'地点|场地|地址|会场|举办|举行|设在|拟在|前往|于$')
VENUE_CAMPUS = re.compile(r'(?:在|于|到|赴)(?:北碚|荣昌)校区(?=\s*(?:参加|开展|进行|举办|举行|参观|担任|服务))')


def normalize_audience_profile(value):
    """Allowlist persisted or model-supplied fields for the public schema."""
    if not isinstance(value, dict):
        return None
    scope = value.get('scope')
    scope = scope if scope in SCOPES else 'unknown'

    roles = value.get('roles')
    grades = value.get('grades')
    campuses = value.get('campuses')
    return {
        'scope': scope,
        'roles': [role for role in ROLES if isinstance(roles, list) and role in roles],
        'grades': sorted({
            grade for grade in grades if isinstance(grade, str) and GRADE.fullmatch(grade)
        }) if isinstance(grades, list) else [],
        'campuses': [campus for campus in CAMPUSES if isinstance(campuses, list) and campus in campuses],
    }


def _enrollment_years(text):
    years = set()
    for group in GRADE_GROUP.findall(text):
        cohorts = list(re.finditer(r'20\d{2}', group))
        years.update(cohort[0] for cohort in cohorts)
        for start, end in zip(cohorts, cohorts[1:]):
            if GRADE_RANGE.fullmatch(group[start.end():end.start()]):
                years.update(str(year) for year in range(int(start[0]), int(end[0]) + 1))
    return sorted(years)


def matches_school_scope_title(title, text, source):
    """Return True if a college source's school-wide title pattern matches without college-only exclusions."""
    if not isinstance(source, dict) or source.get('type') != 'college':
        return False
    pattern = (source.get('school_scope_title_pattern') or '').strip()
    if not pattern:
        return False
    norm_title = normalize('NFKC', title or '')
    norm_text = normalize('NFKC', text or '')
    try:
        if not re.search(pattern, norm_title):
            return False
    except re.error:
        return False
    if COLLEGE_ONLY.search(norm_text) or COLLEGE_EXCLUSION.search(norm_text) or COLLEGE_MEMBERS_ONLY.search(norm_text):
        return False
    college = (source.get('college') or '').strip()
    if college:
        college_internal = re.compile(
            rf'(?:仅限|只限|限于|仅面向)\s*{re.escape(college)}|{re.escape(college)}内部'
        )
        if college_internal.search(norm_text):
            return False
    return True


def extract_audience_profile(title, body, source, assessment=None):
    """Extract scope and allow model suggestions only when supported by eligibility text."""
    title = normalize('NFKC', title or '')
    text = title + '\n' + normalize('NFKC', body or '')
    clauses = CLAUSE_SEPARATOR.split(text)
    positive = [
        clause for clause in clauses
        if not (INELIGIBLE.search(clause) or PRESENTER_DETAIL.search(clause))
    ]
    relevant = [clause for clause in positive if AUDIENCE_CUE.search(clause)]
    # Explicit eligibility takes precedence over incidental mentions in the title or article.
    title_clauses = [clause for clause in CLAUSE_SEPARATOR.split(title) if clause in positive]
    audience_text = SUPPORTING_ROLE.sub('', '\n'.join(relevant or title_clauses))
    roles = [role for role, pattern in ROLES.items() if pattern.search(audience_text)]
    generic_grad = re.search(r'(?<!硕士)(?<!博士)研究生', audience_text)
    if generic_grad and not {'master', 'phd'}.intersection(roles):
        roles.extend(('master', 'phd'))
    if not roles and re.search(r'师生', audience_text):
        roles.extend(ROLES)
    campus_text = '\n'.join(
        VENUE_CAMPUS.sub('', clause) for clause in relevant if not VENUE_DETAIL.search(clause)
    )
    campuses = [campus for campus, label in CAMPUSES.items() if label in campus_text]

    proposed = normalize_audience_profile(assessment)
    open_cohorts = bool(OPEN_COHORT.search(audience_text))
    grades = [] if open_cohorts else _enrollment_years(audience_text)
    if proposed and relevant:
        roles.extend(role for role in proposed['roles'] if MODEL_ROLE_ALIASES[role].search(audience_text))
        campuses.extend(
            campus for campus in proposed['campuses'] if MODEL_CAMPUS_ALIASES[campus].search(campus_text)
        )
        if not open_cohorts:
            stated_years = {year for match in ENROLLMENT_YEAR.findall(audience_text) for year in match}
            grades.extend(year for year in proposed['grades'] if year in stated_years)

    if COLLEGE_ONLY.search(text) or COLLEGE_EXCLUSION.search(text):
        scope = 'college'
    elif any(SCHOOL_WIDE.search(clause) for clause in positive):
        scope = 'school'
    elif re.search(COLLEGE_AUDIENCE, audience_text):
        scope = 'college'
    elif RESTRICTION.search(audience_text):
        scope = 'restricted'
    elif matches_school_scope_title(title, text, source):
        scope = 'school'
    elif source.get('type') in ('college', 'school'):
        scope = source['type']
    elif proposed and proposed['scope'] == 'restricted' and relevant and (roles or grades or campuses):
        scope = 'restricted'
    else:
        scope = 'unknown'

    return normalize_audience_profile({
        'scope': scope, 'roles': roles, 'grades': grades, 'campuses': campuses,
    })
