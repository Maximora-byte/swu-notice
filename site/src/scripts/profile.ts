import { getShanghaiParts } from './notice-dates.ts';

export const PROFILE_STORAGE_KEY = 'swu-notice-profile-v1';

export const ROLE_LABELS = {
  undergrad: '本科生', master: '硕士研究生', phd: '博士研究生', preparatory: '预科生', faculty: '教职工',
} as const;
export const CAMPUS_LABELS = { beibei: '北碚校区', rongchang: '荣昌校区' } as const;

export type ProfileRole = keyof typeof ROLE_LABELS;
export type Campus = keyof typeof CAMPUS_LABELS;
export type MatchLevel = 'high' | 'medium' | 'conditional' | 'low';

const ROLES = Object.keys(ROLE_LABELS) as ProfileRole[];
const CAMPUSES = Object.keys(CAMPUS_LABELS) as Campus[];
const SCOPES = ['school', 'college', 'restricted', 'unknown'] as const;
const STAGES: Record<ProfileRole, readonly string[]> = {
  undergrad: ['大一', '大二', '大三', '大四'],
  master: ['研一', '研二', '研三'],
  phd: ['博一', '博二', '博三', '博四及以上'],
  preparatory: ['预科一年级'],
  faculty: [],
};

export type UserProfile = {
  role?: ProfileRole;
  college?: string;
  grade?: string;
  campus?: Campus;
  topics?: string[];
};

export type AudienceProfile = {
  scope: typeof SCOPES[number];
  roles: ProfileRole[];
  grades: string[];
  campuses: Campus[];
};

export type ProfileNotice = {
  audience_profile?: unknown;
  audience?: string;
  title?: string;
  summary?: string;
  college?: string;
  source_type?: string;
  source_name?: string;
  category?: string;
  notice_kind?: string;
  campus_only?: boolean;
};

export type NoticeMatch = { level: MatchLevel; score: number; reason: string };

function isOption<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && options.some((option) => value === option);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function selected<T extends string>(value: unknown, valid: (option: unknown) => option is T): T[] {
  return Array.isArray(value) ? [...new Set(value.filter(valid))] : [];
}

function isEnrollmentYear(value: unknown): value is string {
  return typeof value === 'string' && /^20\d{2}$/.test(value);
}

export function canonicalCollege(label?: string): string | undefined {
  const value = label?.trim();
  if (!value) return;
  const compact = value.replace(/\s+/g, '');
  if (/^(?:计算机与信息科学学院|计信学院)(?:[/、／]软件学院|[（(]软件学院[）)])?$|^软件学院$/.test(compact)) {
    return '计算机与信息科学学院 / 软件学院';
  }
  return value;
}

function academicYear(now: Date): number {
  const { year, month } = getShanghaiParts(now.getTime());
  return month >= 9 ? year : year - 1;
}

export function gradeOptions(role?: ProfileRole, now = new Date()): { value: string; label: string }[] {
  if (role === 'faculty') return [];
  const stages = role ? STAGES[role].map((label, index) => ({ value: String(index + 1), label })) : [];
  const year = academicYear(now);
  const cohorts = Array.from({ length: 12 }, (_, index) => String(year - index));
  return [...stages, ...cohorts.map((value) => ({ value, label: value + '级' }))];
}

export function parseProfile(value: unknown): UserProfile {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  const fields = record(value);
  if (!fields) return {};
  const profile: UserProfile = {};
  if (isOption(fields.role, ROLES)) profile.role = fields.role;
  if (typeof fields.college === 'string') {
    const college = canonicalCollege(fields.college);
    if (college) profile.college = college;
  }
  if (profile.role !== 'faculty' && typeof fields.grade === 'string') {
    const grade = fields.grade.trim();
    if (isEnrollmentYear(grade) || (profile.role && /^[1-4]$/.test(grade) && Number(grade) <= STAGES[profile.role].length)) {
      profile.grade = grade;
    }
  }
  if (isOption(fields.campus, CAMPUSES)) profile.campus = fields.campus;
  const topics = selected(
    Array.isArray(fields.topics) ? fields.topics.map((topic) => typeof topic === 'string' ? topic.trim() : topic) : [],
    (topic): topic is string => typeof topic === 'string' && Boolean(topic),
  );
  if (topics.length) profile.topics = topics;
  return profile;
}

export function hasProfile(profile: UserProfile): boolean {
  return Boolean(profile.role || profile.college || profile.grade || profile.campus || profile.topics?.length);
}

function gradeLabel(profile: UserProfile): string | undefined {
  if (!profile.grade) return;
  if (isEnrollmentYear(profile.grade)) return profile.grade + '级';
  return profile.role ? STAGES[profile.role][Number(profile.grade) - 1] : undefined;
}

export function profileLabel(profile: UserProfile): string {
  return [
    profile.role && ROLE_LABELS[profile.role],
    profile.college,
    gradeLabel(profile),
    profile.campus && CAMPUS_LABELS[profile.campus],
  ].filter(Boolean).join(' · ') || profile.topics?.join('、') || '';
}

export function parseAudienceProfile(value: unknown): AudienceProfile | undefined {
  const fields = record(value);
  if (!fields || !isOption(fields.scope, SCOPES)) return;
  return {
    scope: fields.scope,
    roles: selected(fields.roles, (role): role is ProfileRole => isOption(role, ROLES)),
    grades: selected(fields.grades, isEnrollmentYear),
    campuses: selected(fields.campuses, (campus): campus is Campus => isOption(campus, CAMPUSES)),
  };
}

const roleSignals: Record<ProfileRole, RegExp> = {
  undergrad: /本科(?:生|学生|[一二三四1-4]年级)|本科(?=师范|[、,，及和与])|大[一二三四1-4]/,
  master: /硕士|硕博|研[一二三1-3]/,
  phd: /博士(?!后)|硕博|博[一二三四1-4]/,
  preparatory: /预科生|预科班/,
  faculty: /教职工|教师|教学人员|专任教师|辅导员/,
};

const schoolAudience = /欢迎广大师生|面向(?:西南大学)?全校|全校(?:各学院|全体|师生|学生|同学|本科生|研究生|教职工|公开|开放|报名|均可|皆可)|(?:学校|校内)各学院|不限学院|(?:面向|欢迎)各学院|各学院学生|跨(?:学院|院)开放|面向(?:我校|西南大学)(?:全体|所有|在校)?(?:师生|学生|同学|本科生|研究生|教职工)/;
const collegeAudience = /(?:仅限|限于|仅面向|面向|限)本院|本院(?:全体|所有|在校)?(?:师生|学生|同学|本科生|研究生|硕士|博士|教职工)/;
const campusSignal = { beibei: /北碚校区|北碚(?=[、和及与/].*荣昌校区)/, rongchang: /荣昌校区|荣昌(?=[、和及与/].*北碚校区)/ };

const broadStudentAudience = /(?:全校|全体|所有|在校|在读|在籍)(?:的)?学生/;
const broadRoleAudience = /师生|不限身份|所有人|各类人员/;
const facultyContext = /教师(?:教育|发展|培训)(?:学院|中心|研究院|基地)|(?:指导|带队)(?:教师|老师)|(?:硕士|博士|研究生|本科生)?(?:指导)?导师/g;
const postdoctoralContext = /博士后/g;

function rolesIn(text: string): ProfileRole[] {
  if (broadRoleAudience.test(text)) return [];
  const roleText = text.replace(facultyContext, '').replace(postdoctoralContext, '');
  const roles = ROLES.filter((role) => roleSignals[role].test(roleText));
  if (/研究生/.test(roleText) && !roles.includes('master') && !roles.includes('phd')) {
    roles.push('master', 'phd');
  }
  if (broadStudentAudience.test(roleText)) {
    return ROLES.filter((role) => role !== 'faculty' || roles.includes(role));
  }
  return roles;
}

type CohortRule = { first: number; last: number; label: string };
const cohortGroup = /((?:20\d{2}\s*级?\s*[、，,和及与至到—–-]\s*)*20\d{2})\s*级(?:\s*([及和或])?\s*(以后|之后|以前|之前))?/g;

function exactCohort(year: number): CohortRule {
  return { first: year, last: year, label: year + '级' };
}

function cohortRulesIn(text: string): CohortRule[] {
  const rules: CohortRule[] = [];
  for (const [, group, inclusive, direction] of text.matchAll(cohortGroup)) {
    const years = [...group.matchAll(/20\d{2}/g)];
    for (const [index, year] of years.entries()) {
      const value = Number(year[0]);
      const previous = years[index - 1];
      if (previous && /^\s*级?\s*[至到—–-]\s*$/.test(group.slice(previous.index + 4, year.index))) {
        const start = Number(previous[0]);
        rules.push({ first: Math.min(start, value), last: Math.max(start, value), label: start + '至' + value + '级' });
      }
      if (!direction || index !== years.length - 1) {
        rules.push(exactCohort(value));
      } else {
        const later = direction === '以后' || direction === '之后';
        rules.push({
          first: later ? value + (inclusive ? 0 : 1) : 2000,
          last: later ? 2099 : value - (inclusive ? 0 : 1),
          label: value + '级' + (inclusive ?? '') + direction,
        });
      }
    }
  }
  return rules;
}

type StageRule = { role?: ProfileRole; year: number; minimum: boolean };
const namedStageRole: Record<string, ProfileRole> = {
  大: 'undergrad', 本科: 'undergrad', 研: 'master', 硕士: 'master', 硕士研究生: 'master',
  博: 'phd', 博士: 'phd', 博士研究生: 'phd', 预科: 'preparatory',
};

function stagesIn(text: string): StageRule[] {
  const rules: StageRule[] = [];
  const pattern = /(大|研|博)([一二三四1-4])((?:及|或)?以上|\+)?|(?:(本科|硕士研究生|博士研究生|研究生|硕士|博士|预科)(?:生)?)?第?([一二三四1-4])年级((?:及|或)?以上|\+)?/g;
  for (const [, short, shortYear, shortMinimum, long, longYear, longMinimum] of text.matchAll(pattern)) {
    const rawYear = shortYear || longYear;
    const year = Number(rawYear) || '一二三四'.indexOf(rawYear) + 1;
    rules.push({ role: namedStageRole[short || long || ''], year, minimum: Boolean(shortMinimum || longMinimum) });
  }
  return rules;
}

function stagesForUser(profile: UserProfile, year: number): { stage?: number; cohort?: string; openEnded: boolean } {
  if (!profile.grade) return { openEnded: false };
  if (isEnrollmentYear(profile.grade)) {
    return { stage: year - Number(profile.grade) + 1, cohort: profile.grade, openEnded: false };
  }
  const stage = Number(profile.grade);
  return { stage, cohort: String(year - stage + 1), openEnded: profile.role === 'phd' && stage === 4 };
}

function audienceFor(notice: ProfileNotice) {
  const audience = notice.audience ?? '';
  const title = notice.title ?? '';
  const summary = notice.summary ?? '';
  const restriction = /(?:仅限|只限|限于|仅面向|只面向|面向|欢迎广大师生|适用对象|参加对象|参与对象|申报对象|报名对象|人群限定|对象[：:为])[^。！？；;\n]*/g;
  const strictRestriction = /(?:仅限|只限|限于|仅面向|只面向)\s*([^。！？；;\n]+)/g;
  // Some notices describe separate actions in successive clauses without repeating the eligibility cue.
  const cohortClauses = summary.split(/[。！？；;\n]/).filter((clause) => /20\d{2}\s*级\s*[及和或]?\s*(?:以后|之后|以前|之前)[^，。]{0,16}(?:本科|硕士|研究生|博士|学生|同学)/.test(clause));
  const listed = [audience, ...(title.match(restriction) ?? []), ...(summary.match(restriction) ?? []), ...cohortClauses].join('。');
  const eligibility = [listed, title].join('。');
  const structured = parseAudienceProfile(notice.audience_profile);

  const schoolInvitation = /欢迎广大师生/.test([audience, title, summary].join('。'));
  const clearlySchoolWide = schoolAudience.test([audience, title, summary].join('。'));
  const strictTargets = [...eligibility.matchAll(strictRestriction)].map(([, target]) => target);
  const explicitCollegeOnly = strictTargets.some((target) => /^本(?:院|学院)/.test(target)
    || Boolean(notice.college && target.startsWith(notice.college)));
  const inferredScope = clearlySchoolWide ? 'school'
    : collegeAudience.test(eligibility) ? 'college'
    : /(?:仅限|限定|仅面向)/.test(eligibility) ? 'restricted'
    : notice.college || notice.source_type === 'college' ? 'college'
    : notice.source_type === 'school' || /西南大学(?:教务处|学生工作部|研究生院|新闻网)|校团委/.test(notice.source_name ?? '') ? 'school'
    : 'unknown';
  const targetScope = structured?.scope;
  const scope = explicitCollegeOnly ? 'college' : schoolInvitation ? 'school'
    : targetScope && targetScope !== 'unknown' ? targetScope : inferredScope;
  const explicitRoles = rolesIn(listed);
  const strictRoles = rolesIn(strictTargets.join('。'));
  const broadRoleEligibility = broadRoleAudience.test(listed) || broadStudentAudience.test(listed);
  const contextRoles = rolesIn(eligibility);
  // Older exports sometimes mistook institution and advising names for eligibility.
  const structuredRoles = structured?.roles.filter((role) =>
    contextRoles.includes(role) || !(
      (role === 'faculty' && eligibility.replace(facultyContext, '') !== eligibility)
      || (role === 'phd' && eligibility.replace(postdoctoralContext, '') !== eligibility)
    )) ?? [];
  const roles = broadRoleEligibility && !strictRoles.length ? explicitRoles
    : structuredRoles.length ? structuredRoles
    : explicitRoles.length ? explicitRoles : rolesIn(title);
  const postdoctoralOnly = !strictRoles.length && strictTargets.some((target) => /^(?:本(?:院|校))?(?:在站)?博士后/.test(target));
  const statedCohorts = cohortRulesIn(eligibility);
  const structuredCohorts = structured?.grades.map((grade) => exactCohort(Number(grade))) ?? [];
  // An open cohort range cannot be represented by the older flat array.
  const hasOpenCohort = statedCohorts.some(({ label }) => /(?:以后|之后|以前|之前)$/.test(label));
  const cohorts = !structuredCohorts.length || hasOpenCohort ? statedCohorts : structuredCohorts;
  const namedStages = stagesIn(eligibility);
  const graduation = /毕业年级|应届毕业生/.test(eligibility);
  const campusTitle = /^(?:[【（(]|关于)?(?:北碚|荣昌)校区(?:的|全体|在校)*(?:学生|师生|本科生|硕士|博士|研究生|预科生|教师|教职工)/.test(title) ? title : '';
  const venue = /地点|场地|地址|会场|(?:活动|讲座|会议|面试|答辩)(?:安排)?[在于]|在(?:北碚|荣昌)校区[^，。]{0,12}(?:举办|举行|召开|开展|进行)/;
  const restrictedCampus = [listed, campusTitle].join('。').split(/[，,。；;（()）\n]/)
    .filter((clause) => !venue.test(clause)).join('。');
  const campuses = structured?.campuses.length ? structured.campuses : CAMPUSES.filter((campus) => campusSignal[campus].test(restrictedCampus));
  return { scope, roles, cohorts, namedStages, graduation, campuses, postdoctoralOnly };
}

function low(reason: string): NoticeMatch {
  return { level: 'low', score: 0, reason };
}

export function matchNotice(notice: ProfileNotice, profile: UserProfile, now = new Date()): NoticeMatch {
  if (notice.notice_kind === 'report') return low('往期报道');
  if (notice.campus_only || notice.source_type === 'dingtalk' || notice.source_type === 'feishu') {
    return { level: 'conditional', score: 0, reason: '需查看原通知' };
  }
  if (!hasProfile(profile)) return { level: 'conditional', score: 0, reason: '尚未设置画像' };

  const targeting = audienceFor(notice);
  const college = canonicalCollege(notice.college);
  const myCollege = canonicalCollege(profile.college);
  const own = Boolean(college && myCollege && myCollege === college);
  if (targeting.scope === 'college' && college && myCollege && !own) return low('外院限定');
  if (profile.role === 'phd' && targeting.postdoctoralOnly) return low('限博士后');
  if (profile.role && targeting.roles.length && !targeting.roles.includes(profile.role)) {
    return low('限' + targeting.roles.map((role) => ROLE_LABELS[role]).join('、'));
  }
  if (profile.campus && targeting.campuses.length && !targeting.campuses.includes(profile.campus)) {
    return low('限' + targeting.campuses.map((campus) => CAMPUS_LABELS[campus]).join('、'));
  }

  const { stage, cohort, openEnded } = stagesForUser(profile, academicYear(now));
  const roleStages = targeting.namedStages.filter((rule) => !rule.role || !profile.role || rule.role === profile.role);
  const yearRestriction = targeting.cohorts.length > 0;
  const stageRestriction = roleStages.length > 0 || targeting.graduation;
  const graduationStage = profile.role && profile.role !== 'phd' && profile.role !== 'faculty' ? STAGES[profile.role].length : undefined;
  const cohortYear = Number(cohort);
  const cohortMatches = !yearRestriction || targeting.cohorts.some(({ first, last }) =>
    first <= last && first <= cohortYear && (openEnded || cohortYear <= last));
  if (cohort && !cohortMatches) {
    return low('限' + [...new Set(targeting.cohorts.map(({ label }) => label))].join('、'));
  }
  if (stage !== undefined && roleStages.length && !roleStages.some((rule) =>
    rule.minimum ? stage >= rule.year || openEnded : stage === rule.year || (openEnded && rule.year >= stage))) {
    return low('培养阶段不符');
  }
  if (targeting.graduation && stage !== undefined && graduationStage !== undefined && stage !== graduationStage) {
    return low('限毕业年级');
  }

  const matchedRole = Boolean(profile.role && targeting.roles.includes(profile.role));
  const matchedCampus = Boolean(profile.campus && targeting.campuses.includes(profile.campus));
  const openEndedGrade = openEnded && (yearRestriction
    || (roleStages.length > 0 && !roleStages.some((rule) => rule.minimum && stage !== undefined && stage >= rule.year)));
  const matchedGrade = Boolean((yearRestriction || stageRestriction) && stage !== undefined && !openEndedGrade
    && cohortMatches && (!targeting.graduation || graduationStage !== undefined));
  const matchedTopic = Boolean(notice.category && profile.topics?.includes(notice.category));
  const missing = [
    targeting.scope === 'college' && (!college || !myCollege) && '学院',
    targeting.roles.length > 0 && !profile.role && '身份',
    (yearRestriction || stageRestriction) && (stage === undefined || openEndedGrade || (targeting.graduation && graduationStage === undefined)) && '年级',
    targeting.campuses.length > 0 && !profile.campus && '校区',
  ].filter(Boolean);
  const reasons = [
    own && '本院',
    targeting.scope === 'school' && '全校公开',
    matchedRole && profile.role && ROLE_LABELS[profile.role],
    matchedGrade && (yearRestriction && cohort && !openEnded ? cohort + '级' : gradeLabel(profile)),
    matchedCampus && profile.campus && CAMPUS_LABELS[profile.campus],
    matchedTopic && '匹配关注分类',
  ].filter(Boolean);
  const score = (targeting.scope === 'school' ? 50 : 0) + (own ? 43 : 0)
    + (matchedRole ? 25 : 0) + (matchedGrade ? 24 : 0) + (matchedCampus ? 15 : 0) + (matchedTopic ? 40 : 0);
  if (missing.length) {
    return { level: 'conditional', score: Math.min(39, score), reason: [...reasons, '需确认' + missing.join('、')].join(' · ') };
  }
  const level = score >= 65 ? 'high' : score >= 40 ? 'medium' : 'conditional';
  return { level, score, reason: reasons.join(' · ') || '适用对象待确认' };
}
