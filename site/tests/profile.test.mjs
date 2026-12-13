import assert from 'node:assert/strict';
import test from 'node:test';
import { deadlineTime, eventTime, getShanghaiParts } from '../src/scripts/notice-dates.ts';
import {
  canonicalCollege,
  gradeOptions,
  hasProfile,
  matchNotice,
  parseAudienceProfile,
  parseProfile,
  profileLabel,
} from '../src/scripts/profile.ts';

const now = new Date('2026-12-11T00:00:00+08:00');
const college = '计算机与信息科学学院 / 软件学院';
const master = { role: 'master', college, grade: '3', campus: 'beibei', topics: ['讲座活动'] };
const publication = {
  source_type: 'college',
  source_name: '计信学院',
  college: '计算机与信息科学学院',
  notice_kind: 'upcoming',
  title: '学位申请安排',
};

test('portrait options label graduate and undergraduate stages and map school year in Shanghai', () => {
  assert.equal(canonicalCollege('软件学院'), college);
  assert.ok(gradeOptions('master', now).some((option) => option.value === '3' && option.label === '研三'));
  assert.ok(gradeOptions('undergrad', now).some((option) => option.value === '4' && option.label === '大四'));
  assert.ok(gradeOptions('phd', now).some((option) => option.value === '4' && option.label === '博四及以上'));
  assert.equal(gradeOptions('faculty', now).length, 0);
  assert.ok(gradeOptions(undefined, new Date('2026-08-31T16:00:00Z'))
    .some((option) => option.value === '2026'));
  assert.equal(profileLabel(master), '硕士研究生 · 计算机与信息科学学院 / 软件学院 · 研三 · 北碚校区');
});

test('local portrait validation accepts JSON and discards invalid or unknown values', () => {
  const profile = parseProfile('{"role":"master","college":"软件学院","grade":"3","campus":"beibei","topics":["讲座活动","讲座活动",1],"private":"no"}');
  assert.deepEqual(profile, master);
  assert.deepEqual(parseProfile({ role: 'unknown', grade: '6', campus: '*', topics: [2, ''] }), {});
  assert.equal(hasProfile(parseProfile('{bad JSON')), false);
  assert.equal(hasProfile({ topics: ['讲座活动'] }), true);
  assert.deepEqual(parseProfile({ role: 'faculty', grade: '2024' }), { role: 'faculty' });
});

test('a third-year master receives an explainable strong match for the same college, cohort, and campus', () => {
  const match = matchNotice({
    ...publication,
    audience_profile: { scope: 'college', roles: ['master'], grades: ['2024'], campuses: ['beibei'] },
  }, master, now);
  assert.equal(match.level, 'high');
  assert.match(match.reason, /本院/);
  assert.match(match.reason, /硕士|研究生/);
  assert.match(match.reason, /2024级|研三/);
  assert.match(match.reason, /北碚/);
});

test('an undergraduate cohort, doctorate role, or other campus cannot bypass stated restrictions', () => {
  const restricted = {
    ...publication,
    audience_profile: { scope: 'school', roles: ['undergrad'], grades: ['2025'], campuses: ['rongchang'] },
  };
  const criteria = { role: 'undergrad', grade: '2', campus: 'rongchang' };
  const hit = matchNotice(restricted, criteria, now);
  assert.equal(hit.level, 'high');
  for (const [change, reason] of [
    [{ role: 'phd' }, /本科生/],
    [{ grade: '1' }, /年级|2025级/],
    [{ campus: 'beibei' }, /荣昌/],
  ]) {
    const miss = matchNotice(restricted, { ...criteria, ...change }, now);
    assert.equal(miss.level, 'low');
    assert.match(miss.reason, reason);
    assert.ok(miss.score < hit.score);
  }
  assert.equal(matchNotice(restricted, { topics: ['讲座活动'] }, now).level, 'conditional');
});

test('known college restrictions and explicit campus-wide availability remain distinct', () => {
  const foreign = { ...publication, college: '物理科学与技术学院' };
  const collegeOnly = matchNotice({ ...foreign, audience: '仅限本院硕士研究生' }, master, now);
  assert.equal(collegeOnly.level, 'low');
  assert.match(collegeOnly.reason, /外院/);
  const schoolWide = matchNotice({
    ...foreign,
    audience: '面向全校硕士研究生',
    category: '讲座活动',
  }, master, now);
  assert.equal(schoolWide.level, 'high');
  assert.match(schoolWide.reason, /全校/);
  assert.match(schoolWide.reason, /关注分类/);
});

test('historic Chinese prose resolves role, explicit stage, enrollment year, and campus', () => {
  const historic = {
    ...publication,
    title: '关于本院研究生三年级办理学位申请的通知',
    audience: '北碚校区研三学生',
    summary: '仅限2024级硕士研究生，提交申请后请等待审核。',
  };
  assert.equal(matchNotice(historic, master, now).level, 'high');
  assert.equal(matchNotice(historic, { ...master, grade: '2' }, now).level, 'low');
  assert.equal(matchNotice(historic, { ...master, campus: 'rongchang' }, now).level, 'low');
  assert.equal(matchNotice(historic, { ...master, role: 'phd' }, now).level, 'low');
  const stageOnly = { ...publication, title: '仅限本院研三学生参加', audience: '研究生三年级' };
  assert.equal(matchNotice(stageOnly, { ...master, grade: '2024' }, now).level, 'high');
  assert.equal(matchNotice(stageOnly, { ...master, grade: '2025' }, now).level, 'low');
});

test('graduate-year wording and doctoral stages respect distinct cohorts', () => {
  const finalMasters = { ...publication, audience: '仅限本院硕士毕业年级学生' };
  assert.equal(matchNotice(finalMasters, master, now).level, 'high');
  assert.equal(matchNotice(finalMasters, { ...master, grade: '2' }, now).level, 'low');
  const seniorDoctoral = { ...publication, audience: '本院博四及以上的博士研究生' };
  assert.equal(matchNotice(seniorDoctoral, { role: 'phd', grade: '2021', college }, now).level, 'high');
  assert.equal(matchNotice(seniorDoctoral, { role: 'phd', grade: '3', college }, now).level, 'low');
  const unknownDoctoralGraduation = { ...publication, audience: '本院博士毕业年级学生' };
  assert.equal(matchNotice(unknownDoctoralGraduation, { role: 'phd', grade: '4', college }, now).level, 'conditional');
});

test('structured audience wins when historic text describes a different group', () => {
  const notice = {
    ...publication,
    summary: '本院本科生曾参加该系列活动。',
    audience: '全校本科生',
    audience_profile: { scope: 'college', roles: ['master'], grades: [], campuses: [] },
  };
  const result = matchNotice(notice, master, now);
  assert.equal(result.level, 'high');
  assert.match(result.reason, /本院/);
  assert.doesNotMatch(result.reason, /全校|本科生/);
});

test('a venue is not a campus eligibility restriction and retrospective reports rank low', () => {
  const publicTalk = {
    ...publication,
    college: '物理科学与技术学院',
    audience: '面向全校师生',
    summary: '地点：荣昌校区礼堂。欢迎大家参与。',
  };
  assert.notEqual(matchNotice(publicTalk, master, now).level, 'low');
  assert.equal(matchNotice({ ...publicTalk, notice_kind: 'report' }, master, now).reason, '往期报道');
});

test('lightweight audience parser only retains supported identifiers', () => {
  assert.deepEqual(parseAudienceProfile({
    scope: 'school', roles: ['master', 'unknown', 'master'], grades: ['2025', 23],
    campuses: ['rongchang', '*'], relevance_score: 99,
  }), { scope: 'school', roles: ['master'], grades: ['2025'], campuses: ['rongchang'] });
  assert.equal(parseAudienceProfile({ scope: false }), undefined);
});

test('event-only dates use Shanghai start of day while date-only deadlines use end of day', () => {
  assert.equal(eventTime('2026-12-19'), Date.parse('2026-12-18T16:00:00Z'));
  assert.equal(deadlineTime('2026-12-19'), Date.parse('2026-12-19T15:59:59Z'));
  assert.equal(eventTime('2026-12-19 14:30'), Date.parse('2026-12-19T06:30:00Z'));
  assert.equal(getShanghaiParts(eventTime('2026-12-19 14:30')).hm, '14:30');
  assert.ok(Number.isNaN(eventTime('2026-02-30')));
  assert.ok(Number.isNaN(eventTime('2026-12-19 24:60')));
  assert.ok(Number.isNaN(eventTime(undefined)));
});

test('an explicit college exclusion takes precedence over a site-wide reference', () => {
  const foreign = {
    ...publication,
    college: '物理科学与技术学院',
    title: '关于本院报名参加全校活动的通知',
    summary: '仅限物理科学与技术学院学生报名。',
  };
  assert.equal(matchNotice(foreign, master, now).level, 'low');
});

test('doctorate fourth year and later represents a range, not a single known cohort', () => {
  const senior = { role: 'phd', grade: '4', college };
  const onlyOneCohort = { ...publication, audience: '本院2023级博士研究生' };
  const hit = matchNotice(onlyOneCohort, senior, now);
  assert.equal(hit.level, 'conditional');
  assert.match(hit.reason, /需确认年级/);
  assert.equal(matchNotice(onlyOneCohort, { ...senior, grade: '2023' }, now).level, 'high');
  assert.equal(matchNotice(onlyOneCohort, { ...senior, grade: '2022' }, now).level, 'low');
});

test('an announced broad audience is not narrowed by a specialised event title', () => {
  const broadTalk = {
    ...publication,
    college: '物理科学与技术学院',
    title: '博士学术论坛活动预告',
    audience: '面向全校师生',
    audience_profile: { scope: 'school', roles: [], grades: [], campuses: [] },
  };
  const result = matchNotice(broadTalk, { role: 'undergrad', college }, now);
  assert.equal(result.level, 'medium');
  assert.match(result.reason, /全校公开/);
});

test('a venue inside an eligibility sentence does not exclude another campus', () => {
  for (const summary of [
    '参加对象：全校硕士研究生，活动地点：荣昌校区。',
    '面向全校硕士研究生，活动在荣昌校区举办。',
  ]) {
    const notice = {
      title: '荣昌校区学术讲座通知',
      source_type: 'school',
      summary,
      audience_profile: { scope: 'school', roles: ['master'], grades: [], campuses: [] },
    };
    const profile = { role: 'master', campus: 'beibei' };
    assert.equal(matchNotice(notice, profile).level, 'high');
    assert.equal(matchNotice({ ...notice, audience_profile: undefined }, profile).level, 'high');
  }
});

test('a teaching college or advising title is not a faculty restriction', () => {
  const training = '教师教育学院';
  const student = { role: 'undergrad', college: training, grade: '2', campus: 'beibei' };
  for (const title of [
    '教师教育学院拟转正预备党员公示',
    '指导教师与带队老师名单公示',
    '本科生导师指导工作安排',
  ]) {
    const notice = { ...publication, college: training, title };
    const result = matchNotice(notice, student, now);
    assert.notEqual(result.level, 'low', title);
    assert.doesNotMatch(result.reason, /教职工/, title);
  }
  const stale = {
    ...publication,
    college: training,
    title: '教师教育学院拟转正预备党员公示',
    audience_profile: { scope: 'college', roles: ['faculty'], grades: [], campuses: [] },
  };
  assert.notEqual(matchNotice(stale, student, now).level, 'low');
  assert.equal(matchNotice({ ...stale, audience: '仅限本院教师、教职工参加' }, student, now).reason, '限教职工');
  assert.equal(matchNotice(stale, { ...student, college: '物理科学与技术学院' }, now).reason, '外院限定');
});

test('campus Mandarin exam wording includes enrolled students and teachers even with legacy faculty-only metadata', () => {
  const notice = {
    title: '关于2026-2027学年秋季学期普通话测试的通知',
    audience: '西南大学在读学生、教师及其他拟参加普通话测试的考生',
    source_type: 'school',
    audience_profile: { scope: 'unknown', roles: ['faculty'], grades: [], campuses: [] },
  };
  for (const role of ['undergrad', 'master', 'phd', 'preparatory', 'faculty']) {
    for (const item of [notice, { ...notice, audience_profile: undefined }]) {
      const result = matchNotice(item, { role, campus: 'beibei' }, now);
      assert.ok(result.level === 'high' || result.level === 'medium', role);
      assert.match(result.reason, /全校公开/);
    }
  }
  const studentsOnly = { ...notice, audience_profile: undefined, audience: '仅限西南大学在读学生' };
  assert.equal(matchNotice(studentsOnly, { role: 'faculty' }, now).level, 'low');
});

test('a later-cohort rule remains open alongside the exact cohort for a second action', () => {
  const notice = {
    title: '普通话及三笔字成绩置换',
    source_type: 'college',
    college: '教师教育学院',
    audience: '2024级及以后全日制本科师范生；三笔字置换仅限2026级',
  };
  const flatProfile = { scope: 'college', roles: ['undergrad'], grades: ['2024', '2026'], campuses: [] };
  const student = { role: 'undergrad', college: notice.college, grade: '2', campus: 'beibei' };
  for (const item of [
    notice,
    { ...notice, audience_profile: flatProfile },
    { ...notice, summary: notice.audience, audience: undefined, audience_profile: flatProfile },
  ]) {
    const result = matchNotice(item, student, now);
    assert.equal(result.level, 'high');
    assert.match(result.reason, /2025级/);
    const older = matchNotice(item, { ...student, grade: '2023' }, now);
    assert.equal(older.level, 'low');
    assert.match(older.reason, /2024级及以后/);
  }
  const exact = { ...notice, audience: '仅限2026级全日制本科师范生' };
  assert.equal(matchNotice(exact, student, now).reason, '限2026级');
  const later = { ...notice, audience: '2024级以后全日制本科师范生', audience_profile: { ...flatProfile, grades: ['2024'] } };
  assert.equal(matchNotice(later, { ...student, grade: '2024' }, now).reason, '限2024级以后');
});

test('postdoctoral wording does not count as eligibility for a doctoral student', () => {
  const notice = { ...publication, title: '博士后科研工作站活动说明' };
  assert.doesNotMatch(matchNotice(notice, { role: 'phd', college }, now).reason, /博士研究生/);
  const excluded = { ...notice, audience: '仅限博士后报名' };
  assert.equal(matchNotice(excluded, { role: 'phd', college }, now).level, 'low');
  const invited = { ...notice, audience: '仅限博士研究生报名' };
  assert.match(matchNotice(invited, { role: 'phd', college }, now).reason, /博士研究生/);
});

test('an invitation to all teachers and students opens a contribution call without erasing a college limit', () => {
  const notice = {
    ...publication,
    title: '学术会议征稿启事',
    college: '物理科学与技术学院',
    summary: '欢迎广大师生投稿。',
    audience_profile: { scope: 'college', roles: [], grades: [], campuses: [] },
  };
  for (const item of [notice, { ...notice, audience_profile: undefined }]) {
    const result = matchNotice(item, master, now);
    assert.equal(result.level, 'medium');
    assert.match(result.reason, /全校公开/);
  }
  const excluded = { ...notice, audience: '仅限本院师生投稿', audience_profile: { ...notice.audience_profile, scope: 'school' } };
  assert.equal(matchNotice(excluded, master, now).reason, '外院限定');
});
