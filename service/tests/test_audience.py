import unittest

from swu_notice.audience import extract_audience_profile


COLLEGE = {'type': 'college'}
SCHOOL = {'type': 'school', 'name': '本科生院'}


class AudienceProfileTest(unittest.TestCase):
    def test_library_recruitment_grounds_all_supported_dimensions(self):
        body = (
            '图书馆招募北碚校区2023、2024、2025、2026级本科生及预科生参加志愿服务。'
            '荣昌校区是活动地点，由王某博士、张某教授介绍项目。'
        )
        assessment = {
            'scope': 'school',
            'roles': ['undergrad', 'preparatory', 'phd', 'faculty', 'private-value'],
            'grades': ['2023', '2024', '2025', '2026', '2027'],
            'campuses': ['beibei', 'rongchang'],
            'relevance_score': 99,
        }
        expected = {
            'scope': 'school',
            'roles': ['undergrad', 'preparatory'],
            'grades': ['2023', '2024', '2025', '2026'],
            'campuses': ['beibei'],
        }
        self.assertEqual(expected, extract_audience_profile('志愿服务通知', body, SCHOOL, assessment))
        self.assertEqual(expected, extract_audience_profile('志愿服务通知', body, SCHOOL))

    def test_participation_verbs_identify_role_in_prose(self):
        for verb in ('招募', '招聘', '招收', '组织', '选拔'):
            with self.subTest(verb=verb):
                profile = extract_audience_profile('活动通知', f'{verb}2024级硕士研究生参加。', SCHOOL)
                self.assertEqual(['master'], profile['roles'])
                self.assertEqual(['2024'], profile['grades'])

    def test_inclusive_college_wording_and_explicit_exclusions(self):
        opening = '本院学生及全校有兴趣的同学均可报名参加。'
        self.assertEqual('school', extract_audience_profile('通知', opening, COLLEGE)['scope'])
        for body in (
            opening + '外院学生不得报名。',
            '面向全校宣传，报名仅限本院学生。',
            '不接受其他学院学生报名。',
            opening + '谢绝外学院学生报名。',
        ):
            with self.subTest(body=body):
                self.assertEqual('college', extract_audience_profile('通知', body, COLLEGE)['scope'])

    def test_school_source_defaults_to_school_without_explicit_scope(self):
        profile = extract_audience_profile('选课通知', '选课系统将于下周开放。', SCHOOL)
        self.assertEqual({'scope': 'school', 'roles': [], 'grades': [], 'campuses': []}, profile)
        self.assertEqual('restricted', extract_audience_profile('通知', '仅限取得邀请者。', SCHOOL)['scope'])

    def test_accepts_grounded_model_aliases_but_rejects_other_school_scope(self):
        body = '报名对象：北碚同学中的本科及预科。报名对象须于2024年入学。'
        assessment = {
            'scope': 'school',
            'roles': ['undergrad', 'preparatory', 'faculty'],
            'grades': ['2024', '2025'],
            'campuses': ['beibei', 'rongchang'],
        }
        profile = extract_audience_profile('活动通知', body, COLLEGE, assessment)
        self.assertEqual({
            'scope': 'college', 'roles': ['undergrad', 'preparatory'],
            'grades': ['2024'], 'campuses': ['beibei'],
        }, profile)

    def test_guest_credentials_and_venue_are_not_audience_evidence(self):
        body = '面向全校本科生，博士研究生导师张某担任主讲，活动地点为荣昌校区。'
        assessment = {'roles': ['phd', 'faculty'], 'grades': ['2024'], 'campuses': ['rongchang']}
        self.assertEqual({
            'scope': 'school', 'roles': ['undergrad'], 'grades': [], 'campuses': [],
        }, extract_audience_profile('通知', body, COLLEGE, assessment))

    def test_campus_of_participation_does_not_narrow_recruitment(self):
        body = '招募本科生在荣昌校区开展志愿服务。'
        profile = extract_audience_profile('志愿活动', body, SCHOOL, {'campuses': ['rongchang']})
        self.assertEqual([], profile['campuses'])

    def test_explicitly_ineligible_roles_do_not_appear_as_eligible(self):
        body = '报名对象为本科生。博士研究生不得报名。'
        self.assertEqual(['undergrad'], extract_audience_profile('报名通知', body, SCHOOL, {
            'roles': ['undergrad', 'phd'],
        })['roles'])

    def test_college_name_and_advisers_do_not_make_faculty_the_audience(self):
        body = '教师教育学院组织全校本科生报名。博士研究生导师负责指导。'
        self.assertEqual(['undergrad'], extract_audience_profile('选拔通知', body, COLLEGE, {
            'roles': ['undergrad', 'phd', 'faculty'],
        })['roles'])

    def test_unrelated_titles_and_organizers_do_not_ground_roles(self):
        for title, body in (
            ('本科教学工作会议', '会议时间将另行通知。'),
            ('学术报告：主讲人：王某博士', '请关注报名时间。'),
            ('活动通知', '本科生院和研究生院组织全校学生参加。'),
        ):
            with self.subTest(title=title, body=body):
                profile = extract_audience_profile(title, body, SCHOOL, {'roles': ['undergrad', 'phd']})
                self.assertEqual([], profile['roles'])

    def test_narrow_restriction_is_retained_for_college_source(self):
        profile = extract_audience_profile('会议通知', '仅限取得邀请的代表参加。', COLLEGE)
        self.assertEqual('restricted', profile['scope'])

    def test_open_cohort_bounds_do_not_export_finite_endpoints(self):
        for body in ('面向2024级及以后本科生开放，2026级新生也可申请。', '面向2024年以后入学的本科生。'):
            with self.subTest(body=body):
                profile = extract_audience_profile('通知', body, SCHOOL, {'grades': ['2024', '2026']})
                self.assertEqual([], profile['grades'])

    def test_grade_ranges_and_disconnected_cohorts_still_differ(self):
        for text, expected in (
            ('2023至2025级', ['2023', '2024', '2025']),
            ('2023、2025级', ['2023', '2025']),
        ):
            with self.subTest(text=text):
                profile = extract_audience_profile('招聘通知', f'对象：{text}硕士研究生', COLLEGE)
                self.assertEqual(expected, profile['grades'])

    def test_college_source_school_scope_title_pattern_and_exclusions(self):
        ylpsy = {
            'id': 'college-ylpsy',
            'name': '袁隆平书院（创新创业学院）',
            'type': 'college',
            'college': '袁隆平书院',
            'school_scope_title_pattern': '西南大学|全校|创新创业|大创|中国国际大学生创新大赛|挑战杯|竞赛|众创空间',
        }
        open_profile = extract_audience_profile(
            '关于开展2026年西南大学大学生创新创业训练计划项目申报的通知',
            '请各学院组织本科生按时提交立项申请。',
            ylpsy,
        )
        self.assertEqual('school', open_profile['scope'])
        self.assertEqual(['undergrad'], open_profile['roles'])

        # Unmatched regular college notice stays college-scoped.
        regular = extract_audience_profile('袁隆平书院关于2026年秋季班主任选聘的通知', '请按要求报名。', ylpsy)
        self.assertEqual('college', regular['scope'])

        # Explicit college-only exclusions override school_scope_title_pattern.
        for body in (
            '仅限本院学生报名参加。',
            '面向袁隆平书院内部学生开展选拔。',
            '外院学生不得报名本次创新创业培训。',
            '仅限本院团队申报。',
        ):
            with self.subTest(body=body):
                restricted = extract_audience_profile('中国国际大学生创新大赛校内培训通知', body, ylpsy)
                self.assertNotEqual('school', restricted['scope'])


if __name__ == '__main__':
    unittest.main()
