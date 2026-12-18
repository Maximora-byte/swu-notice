import json
import os
import unittest
from unittest.mock import Mock, patch

import httpx
from openai import APITimeoutError

from swu_notice.analyzer import (
    CATEGORIES,
    NOTICE_KINDS,
    Analyzer,
    analyze_rules,
    clean_excerpt,
    classify_category,
    classify_notice_kind,
    extract_deadline,
    grounded_event_date,
    normalize_deadline,
    reader_deadline,
)
from swu_notice.dingtalk_dws import DINGTALK_SOURCE
from swu_notice.feishu_lark import FEISHU_SOURCE


COLLEGE = {'id': 'math', 'type': 'college', 'name': '数学与统计学院'}
WECHAT = {'id': 'swu-wechat', 'type': 'wechat', 'name': '西南大学公众号'}
CAMPUS = {'id': 'campus-portal', 'type': 'campus', 'name': '融合门户', 'visibility': 'campus_only'}


class AnalyzerTest(unittest.TestCase):
    def test_prefilters_do_not_call_openai(self):
        client = Mock()
        analyzer = Analyzer({}, client)
        report = analyzer.analyze({'title': '喜报 | 学院获奖', 'body_text': '学院荣获一等奖。'}, WECHAT)
        procurement = analyzer.analyze({'title': '实验器材采购公告'}, COLLEGE)
        self.assertFalse(report['is_notice'])
        self.assertEqual(procurement['relevance_score'], 10)
        self.assertEqual(procurement['category'], '行政人事')
        self.assertEqual(procurement['notice_kind'], 'upcoming')
        client.chat.completions.create.assert_not_called()

    def test_structured_output(self):
        client = Mock()
        create = client.chat.completions.create
        output = {'is_notice': True, 'relevance_score': 85, 'audience': '全校本科生',
                  'category': '教务培养', 'notice_kind': 'upcoming', 'deadline': '2026-12-15 17:00',
                  'eligibility': 'matches', 'eligibility_quote': '全校本科生',
                  'action_status': 'open', 'deadline_scope': 'reader', 'deadline_quote': '12月15日17:00前完成报名',
                  'summary': '完成报名', 'reason': '全校'}
        create.return_value.choices = [Mock(message=Mock(content=json.dumps(output)))]
        result = Analyzer({'身份': '本科生'}, client).analyze(
            {'title': '喜报 | 竞赛报名开始', 'body_text': '全校本科生开放报名，12月15日17:00前完成报名',
             'published_at': '2026-12-08'}, WECHAT)
        self.assertEqual(result['summary'], '完成报名')
        self.assertEqual(result['summary_source'], 'ai')
        self.assertEqual(result['category'], '教务培养')
        self.assertEqual(result['notice_kind'], 'upcoming')
        self.assertEqual(result['ai_reason'], '全校')
        self.assertEqual(result['deadline'], output['deadline'])
        request = create.call_args.kwargs
        self.assertTrue(request['response_format']['json_schema']['strict'])
        props = request['response_format']['json_schema']['schema']['properties']
        self.assertEqual(props['category']['enum'], list(CATEGORIES))
        self.assertEqual(props['notice_kind']['enum'], list(NOTICE_KINDS))
        self.assertFalse(request['store'])
        self.assertIn('本科生', request['messages'][0]['content'])
        self.assertIn('+08:00', json.loads(request['messages'][1]['content'])['as_of'])

        # Invalid category/notice_kind values returned by AI fall back to local classifiers.
        bad_output = {**output, 'category': '无效分类', 'notice_kind': 'invalid_kind'}
        create.return_value.choices = [Mock(message=Mock(content=json.dumps(bad_output)))]
        fallback_res = Analyzer({}, client).analyze(
            {'title': '关于2026年本科生国家奖学金推荐人选公示', 'body_text': '公示名单如下'}, WECHAT)
        self.assertEqual(fallback_res['category'], '奖助评优')
        self.assertEqual(fallback_res['notice_kind'], 'publicity')

    @patch.dict(os.environ, {'OPENAI_API_KEY': ''})
    def test_fallback_distinguishes_open_and_internal_events(self):
        analyzer = Analyzer({})
        open_event = {'title': '数学建模竞赛报名', 'body_text': '面向全校本科生，报名截至12月15日 17:00',
                      'published_at': '2026-12-08'}
        result = analyzer.analyze(open_event, COLLEGE)
        self.assertTrue(55 <= result['relevance_score'] <= 80)
        self.assertEqual(result['deadline'], '2026-12-15 17:00')
        internal = analyzer.analyze({'title': '学术型硕士答辩通知'}, COLLEGE)
        self.assertLess(internal['relevance_score'], 40)
        client = Mock()
        client.chat.completions.create.side_effect = APITimeoutError(request=httpx.Request('POST', 'https://example.org'))
        analyzer = Analyzer({}, client)
        with self.assertLogs(level='WARNING'):
            self.assertEqual(analyzer.analyze(open_event, COLLEGE), result)
        self.assertEqual(analyzer.analyze(open_event, COLLEGE), result)
        client.chat.completions.create.assert_called_once()

    def test_noise_static_nav_and_campus_only_skip_openai(self):
        client = Mock()
        analyzer = Analyzer({}, client)
        for record in (
            {'title': '28', 'body_text': '正文内容'},
            {'title': '2026-12-04', 'body_text': '正文内容'},
            {'title': '·', 'body_text': '正文内容'},
            {'title': '查看详情', 'body_text': '正文内容'},
            {'title': '学院简介', 'body_text': '学院基本情况介绍', 'published_at': None},
        ):
            res = analyzer.analyze(record, COLLEGE)
            self.assertFalse(res['is_notice'])
            self.assertEqual(res['ai_reason'], '导航或无效标题预筛')
        campus_by_source = analyzer.analyze(
            {'title': '校内系统通知', 'body_text': '各学院： 请 于 12 月 15 日 前 完 成 填 报 。'},
            CAMPUS,
        )
        self.assertTrue(campus_by_source['is_notice'])
        self.assertEqual(campus_by_source['summary_source'], 'rule')
        self.assertEqual(campus_by_source['summary'], '请于12月15日前完成填报。')
        campus_by_record = analyzer.analyze(
            {'title': '校内通知', 'body_text': '全校本科生： 请按要求核对信息。', 'campus_only': True},
            COLLEGE,
        )
        self.assertEqual(campus_by_record['summary_source'], 'rule')
        self.assertEqual(campus_by_record['summary'], '请按要求核对信息。')
        client.chat.completions.create.assert_not_called()

    def test_clean_excerpt_cleans_spacing_salutations_and_truncates_cleanly(self):
        raw = "各 二级 单位 ： 关于 “ 奖学金 ” 评 选 ， 请于 12 月 15 日 前 提 交 申 请 表 。"
        self.assertEqual(clean_excerpt(raw), "关于“奖学金”评选，请于12月15日前提交申请表。")
        two_sentences = "各位同学：请在十二月十五日前完成网上选课确认并核对个人课表信息。逾期未确认者系统将自动锁定不再受理补选申请。"
        self.assertEqual(
            clean_excerpt(two_sentences, max_len=40),
            "请在十二月十五日前完成网上选课确认并核对个人课表信息。",
        )
        no_period = "全校师生：请按通知要求提交材料（包括电子版与纸质版盖章件并附说明清单"
        truncated = clean_excerpt(no_period, max_len=12)
        self.assertEqual(truncated, "请按通知要求提交材料…")
        self.assertLessEqual(len(truncated), 12)

    def test_extract_deadline_handles_dash_ranges_and_spaced_colons(self):
        ugs_body = (
            "一、选课时间\n"
            "2026 年 12 月 4 日 12 ： 00—12 月 11 日 12 ： 00 。\n"
            "本科生院\n2026 年 12 月 1 日"
        )
        self.assertEqual(extract_deadline(ugs_body, "2026-12-01"), "2026-12-11 12:00")
        self.assertEqual(extract_deadline("选课时间：12月4日 12:00 - 12月11日 12:00", "2026-12-01"), "2026-12-11 12:00")
        self.assertEqual(extract_deadline("报名时间：2026.12.04~2026.12.11", "2026-12-01"), "2026-12-11")
        self.assertEqual(extract_deadline("选课时间：2027年1月2日—1月9日 17:00", "2026-12-20"), "2027-01-09 17:00")

    def test_extract_deadline_ignores_publish_date_near_deadline_words(self):
        cases = (
            "关于XX竞赛报名截止的通知\n2026-12-04",
            "关于XX项目报名截止通知\n发布时间：2026-12-04",
            "报名截止时间另行通知，发布日期：2026年12月4日",
            "2026年12月4日发布，请于报名截止前提交材料",
            "请于报名截止前完成填报。2026年12月4日",
        )
        for text in cases:
            with self.subTest(text=text):
                self.assertIsNone(extract_deadline(text, "2026-12-04"))
        self.assertEqual(
            extract_deadline("报名截止（2026-12-04发布），请于12月15日17:00前提交", "2026-12-04"),
            "2026-12-15 17:00",
        )

    def test_private_im_stays_local_by_default_unless_opted_in(self):
        client = Mock()
        with patch.dict(os.environ, {'OPENAI_ALLOW_PRIVATE_IM': ''}):
            local = Analyzer({}, client)
            for src, url in ((DINGTALK_SOURCE, 'dingtalk://message/1'), (FEISHU_SOURCE, 'feishu://message/1')):
                res = local.analyze({'title': '课务通知', 'url': url, 'body_text': '请于12月15日前填报表格', 'published_at': '2026-12-08'}, src)
                self.assertTrue(res['is_notice'])
                self.assertEqual(res['summary_source'], 'rule')
                self.assertEqual(res['deadline'], '2026-12-15')
        client.chat.completions.create.assert_not_called()

        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 90, 'audience': '本科生', 'category': '教务培养',
            'notice_kind': 'upcoming', 'deadline': '2026-12-15', 'summary': '填报课务表格', 'reason': '有截止事项',
        })))]
        with patch.dict(os.environ, {'OPENAI_ALLOW_PRIVATE_IM': 'true'}):
            opted_in = Analyzer({}, client)
            res = opted_in.analyze({'title': '课务通知', 'url': 'feishu://message/1', 'body_text': '请于12月15日前填报表格'}, FEISHU_SOURCE)
            self.assertEqual(res['summary_source'], 'ai')
        client.chat.completions.create.assert_called_once()

    @patch.dict(os.environ, {'OPENAI_API_KEY': ''})
    def test_taxonomy_masking_precedence_and_temporal_classification(self):
        swu_ugs = {'id': 'swu-ugs', 'type': 'school', 'name': '本科生院'}
        swu_career = {'id': 'swu-career', 'type': 'school', 'name': '就业网'}
        college_agronomy = {'id': 'college-agronomy', 'type': 'college', 'name': '农学与生物科技学院'}
        college_law = {'id': 'college-law', 'type': 'college', 'name': '法学院'}
        cases = [
            ('专职辅导员考核述职会', '', COLLEGE, '行政人事', 'report'),
            ('中共西南大学创新创业学院委员会理论学习中心组学习会议简报', '会议围绕科研育人展开学习。', COLLEGE, '党建思政', 'report'),
            ('西南大学2026年全职博士后招聘公告', '', {'id': 'swu-main', 'type': 'school', 'name': '西南大学'}, '招生就业', 'upcoming'),
            ('2026年博士研究生“申请-考核制”招生工作实施细则', '', COLLEGE, '教务培养', 'upcoming'),
            ('关于开展2026年大学体育选课的通知', '2026年12月4日12:00—12月11日12:00。', swu_ugs, '教务培养', 'upcoming'),
            ('关于2026年“十四五”国家规划教材拟推荐名单公示', '', swu_ugs, '教务培养', 'publicity'),
            ('关于2026年本科生国家奖学金推荐人选公示', '', {'id': 'swu-xsc', 'type': 'school', 'name': '学工在线'}, '奖助评优', 'publicity'),
            ('农学与生物科技学院: 学院开展实验室安全专项督查', '', college_agronomy, '校园生活', 'report'),
            ('关于开展2026年实验室安全专项督查的通知', '', college_agronomy, '校园生活', 'upcoming'),
            ('2026年迎新晚会圆满举办', '', COLLEGE, '学生活动', 'report'),
            ('因公临时出国报告', '', {'id': 'swu-gjc', 'type': 'school', 'name': '国际合作与交流处'}, '行政人事', 'report'),
            ('工程技术学院入党积极分子赴柳荫镇开展实践研学活动', '', {'id': 'college-gcjsxy', 'type': 'college', 'name': '工程技术学院'}, '党建思政', 'report'),
            ('文学院参与第十二届志愿服务品牌交流大会', '', {'id': 'college-chinese', 'type': 'college', 'name': '文学院'}, '学生活动', 'report'),
            ('文学院举办“青桃”悦读会', '', {'id': 'college-chinese', 'type': 'college', 'name': '文学院'}, '学生活动', 'report'),
            ('关于开展2026年首次招生专业评估审核工作的通知', '', swu_ugs, '教务培养', 'upcoming'),
            ('计信学院学术型博士2026年秋季学期学位论文答辩安排公告', '', {'id': 'cis-gztz', 'type': 'college', 'name': '计信学院'}, '教务培养', 'upcoming'),
            ('关于开展2026年宿舍风采大赛暨寝室文化节的通知', '', {'id': 'swu-gqt', 'type': 'school', 'name': '校团委'}, '学生活动', 'upcoming'),
            ('关于举办“我心中的好老师”演讲比赛的通知', '', {'id': 'swu-gqt', 'type': 'school', 'name': '校团委'}, '学生活动', 'upcoming'),
            ('关于张某等预备党员转正的公示', '', COLLEGE, '党建思政', 'publicity'),
            ('校园读书分享活动精彩回顾', '本期校园读书沙龙顺利举办。', WECHAT, '学生活动', 'report'),
            ('丝路青春丨学院团委“绘安全·讲诚信·创青春”文创作品征集比赛决赛路演顺利举办', '', COLLEGE, '学生活动', 'report'),
            ('学院第四届大学生职业规划大赛顺利举行', '', COLLEGE, '招生就业', 'report'),
            ('【通知公告】关于拟提名“2026年度四川省科学技术奖候选项目”的公示', '', COLLEGE, '学术科研', 'publicity'),
            ('西南大学拟转化科技成果信息公示', '', COLLEGE, '学术科研', 'publicity'),
            ('新传讲坛总第244期 | 李道新：电影史——从『重写』到『重构』', '', COLLEGE, '学术科研', 'report'),
            ('讲座通知：论阿尔都塞的“哲学实践”概念', '', COLLEGE, '学术科研', 'upcoming'),
            ('工程技术学院2025-2026学年本科生综合考评公示', '', COLLEGE, '奖助评优', 'publicity'),
            ('文学院工会组织教职工开展秋游活动', '', COLLEGE, '行政人事', 'report'),
            ('学院组织教职工赴遵义开展“弘扬伟大长征精神，走好新的长征路”红色实践学习活动', '', COLLEGE, '党建思政', 'report'),
            ('学院获批一门2026年重庆市高校一流本科课程', '', COLLEGE, '教务培养', 'report'),
            ('西南大学计算机与信息科学学院 软件学院2027年硕博连读研究生选拔实施细则', '', {'id': 'cis-gztz', 'type': 'college', 'name': '计信学院'}, '教务培养', 'upcoming'),
            ('人工智能学院关于数据科学与工程系系主任拟聘人选的公示', '', COLLEGE, '行政人事', 'publicity'),
            ('学术预报：Mei Peng——风味与质地的心理表象', '', COLLEGE, '学术科研', 'upcoming'),
        ]
        for title, body, source, expected_cat, expected_kind in cases:
            with self.subTest(title=title):
                self.assertEqual(classify_category(title, body, source), expected_cat)
                deadline = extract_deadline(f'{title}\n{body}', '2026-12-01')
                self.assertEqual(classify_notice_kind(title, body, source, deadline), expected_kind)

        # Body-lead disambiguation for ambiguous event/lecture titles
        self.assertEqual(
            classify_notice_kind(
                '西南政法大学王煜宇教授来院讲学',
                '12 月 1 日 下 午 ， 王煜宇教授应邀莅临学院作题为“民法典编纂”的学术报告。',
                college_law,
            ),
            'report',
        )
        self.assertEqual(
            classify_notice_kind(
                '西南政法大学王煜宇教授来院讲学',
                '时 间 ： 2026年12月20日 14:30\n地 点 ： 法学院301\n欢迎广大师生参加聆听。',
                college_law,
            ),
            'upcoming',
        )
        self.assertEqual(
            classify_notice_kind('2026年重庆随机动力系统研讨会', '12月1日，研讨会在我院顺利召开。', COLLEGE),
            'report',
        )
        self.assertEqual(
            classify_notice_kind('2026年重庆随机动力系统研讨会', '时间：2026年12月22日 地点：数学楼报告厅', COLLEGE),
            'upcoming',
        )

        # "公示已结束" alone without list nouns is NOT publicity
        self.assertNotEqual(classify_notice_kind('关于近期评优公示已结束的说明', '', COLLEGE), 'publicity')

        # Title-first prevents incidental body words from overriding clear title; generic title uses body[:1200]
        self.assertEqual(
            classify_category('关于开展2026年学生体测补测的通知', '请辅导员组织好奖学金与科研申报宣传工作。', COLLEGE),
            '教务培养',
        )
        self.assertEqual(
            classify_category('通知', '各学院：请组织学生按时完成四六级及期末考试报名确认。', COLLEGE),
            '教务培养',
        )
        self.assertEqual(classify_category('重要公告', '请查看附件详情。', swu_career), '招生就业')
        self.assertEqual(classify_category('关于课程建设项目的立项公告', '', swu_ugs), '教务培养')

        # Combined analyze() output for sport course selection checks deadline + category + kind
        ugs_res = Analyzer({}).analyze({
            'title': '关于开展2026年大学体育选课的通知',
            'body_text': '一、选课时间\n2026 年 12 月 4 日 12 ： 00—12 月 11 日 12 ： 00 。',
            'published_at': '2026-12-01',
        }, swu_ugs)
        self.assertEqual(ugs_res['category'], '教务培养')
        self.assertEqual(ugs_res['notice_kind'], 'upcoming')
        self.assertEqual(ugs_res['deadline'], '2026-12-11 12:00')

    @patch.dict(os.environ, {'OPENAI_API_KEY': ''})
    def test_temporal_published_at_comparison_and_past_deadline_guards(self):
        analyzer = Analyzer({})

        # Exact screenshot bug: Dec 8 post reporting Dec 2 meeting with "参加会议"
        joint_meeting = analyzer.analyze({
            'title': '学院召开2026年第46次党政联席会',
            'body_text': '12月2日下午，学院召开2026年第46次党政联席会。会议由学院党委书记严怡主持，学院党政领导班子成员参加会议。',
            'published_at': '2026-12-08',
        }, COLLEGE)
        self.assertEqual(joint_meeting['category'], '行政人事')
        self.assertEqual(joint_meeting['notice_kind'], 'report')
        self.assertIsNone(joint_meeting['deadline'])

        # Multi-character time-of-day datelines & past range must resolve to 'report' with no deadline
        dateline_cases = [
            ('重庆市教师教育培训开班仪式举行', '12月5日上午，开班仪式在师元讲堂举行。', '2026-12-06'),
            ('学院开展应届毕业本科生代表午间沙龙', '11月12日中午，植物保护学院在34教115会议室举办沙龙。', '2026-11-23'),
            ('西南大学第十八届哲学月系列活动闭幕式', '11月27日晚，闭幕式在201学术报告厅隆重举行。', '2026-12-02'),
            ('学院举办含弘大讲堂', '11月20日19：00，讲座在三教3326报告厅举办。', '2026-11-25'),
            ('数海扬帆，学苑撷英——学院第十五届数学文化节', '2026年11月27日到11月29日，第十五届数学文化节如期举行。', '2026-12-08'),
            ('学院召开2027年国家级项目申报选题论证会', '12月1日下午，学院选题论证会在8403召开。', '2026-12-03'),
        ]
        for title, body, pub in dateline_cases:
            with self.subTest(title=title):
                res = analyzer.analyze({'title': title, 'body_text': body, 'published_at': pub}, COLLEGE)
                self.assertEqual(res['notice_kind'], 'report')
                self.assertIsNone(res['deadline'])

        # Ongoing range (ends after published_at) with action cues must NOT be downgraded to report
        ongoing = classify_notice_kind(
            '关于2026年校园文化展示周安排',
            '12月5日至12月15日，展示周在中心广场开放，请于12月15日前报名参加。',
            COLLEGE,
            deadline='2026-12-15',
            published_at='2026-12-08',
        )
        self.assertEqual(ongoing, 'upcoming')

        # Future dateline with future cues stays upcoming
        future_dateline = classify_notice_kind(
            '学术沙龙安排',
            '12月15日上午，学院将在报告厅召开学术沙龙，欢迎广大师生参加。',
            COLLEGE,
            published_at='2026-12-08',
        )
        self.assertEqual(future_dateline, 'upcoming')

        # Explicit notice citing an older regulation date inside 《...》 stays upcoming
        cited_reg = analyzer.analyze({
            'title': '关于2026年朱继伟助学金评选的通知',
            'body_text': '各年级：根据《西南大学植物保护学院朱继伟助学金管理办法（2026年11月11日修订）》，现将评选工作通知如下。',
            'published_at': '2026-11-17',
        }, COLLEGE)
        self.assertEqual(cited_reg['notice_kind'], 'upcoming')

        # Genuine upcoming / publicity edge cases must not regress
        long_abstract_seminar = analyzer.analyze({
            'title': '重庆大学周国立教授学术报告（20261129）',
            'body_text': '报告题目：' + ('Global well-posedness and regularity of stochastic PDEs ' * 5)
                         + '\n时间：2026年11月29日 15:00\n地点：数学大楼301',
            'published_at': '2026-11-26',
        }, COLLEGE)
        self.assertEqual(long_abstract_seminar['notice_kind'], 'upcoming')

        detail_rules = analyzer.analyze({
            'title': '音乐学院2027年接收推荐免试硕士研究生复试录取工作细则',
            'body_text': '根据学校工作要求，现将复试工作细则公布如下。',
            'published_at': '2026-09-15',
        }, COLLEGE)
        self.assertEqual(detail_rules['notice_kind'], 'upcoming')

        invite = analyzer.analyze({
            'title': '邀请函 | 诚邀广大用人单位到西南大学音乐学院选聘英才',
            'body_text': '尊敬的用人单位：诚邀贵单位莅临选聘。',
            'published_at': '2026-10-01',
        }, COLLEGE)
        self.assertEqual(invite['notice_kind'], 'upcoming')

        result_pub = analyzer.analyze({
            'title': '资源环境学院2026年中华魂活动评审结果公布',
            'body_text': '现将评审结果公布如下。',
            'published_at': '2026-12-01',
        }, COLLEGE)
        self.assertEqual(result_pub['notice_kind'], 'publicity')

        # extract_deadline past-date filtering & explicit-year rollover boundaries
        self.assertIsNone(extract_deadline('2026年11月27日到11月29日，活动如期举行。', '2026-12-08'))
        self.assertEqual(
            extract_deadline('截至2026年6月30日任职满三年者，请于2026年12月15日前提交材料。', '2026-11-24'),
            '2026-12-15',
        )
        # Explicit-year range with published_at=None does not falsely roll 2026-02-01 into next year
        self.assertEqual(extract_deadline('2026年1月30日-2月1日，国际会议在渝举行。', None), '2026-02-01')
        cnml_report = analyzer.analyze({
            'title': '第四届通信网络与机器学习国际学术会议（CNML 2026）圆满落幕',
            'body_text': '2026年1月30日-2月1日，大会在重庆成功举办。',
            'published_at': None,
        }, COLLEGE)
        self.assertEqual(cnml_report['notice_kind'], 'report')
        self.assertIsNone(cnml_report['deadline'])
        # Cross-year range still rolls end date to next year
        self.assertEqual(extract_deadline('活动时间：2026年12月28日—1月5日', '2026-12-20'), '2027-01-05')

        # Tight BODY_UPCOMING_CUES prose guards: mid-article "申请...于", "欢迎...感谢", "截至2026年" stay report
        prose_false_cues = [
            (
                '党支部书记例会暨发展党员工作流程与实操培训会',
                '11月27日下午3：30，学院于研二教室召开党支部书记例会暨发展党员工作流程与实操培训会。'
                '邀请学校党委组织部老师作专题辅导。系统梳理申请入党、确定入党积极分子等对基层党建的意义。',
                '2026-12-01',
            ),
            (
                '“聆听前辈故事，传承兽医精神”——老教授面对面交流座谈会',
                '11月13日下午，学院“聆听前辈故事，传承兽医精神”座谈会顺利举办。'
                '学院对其应邀出席表示热烈欢迎与衷心感谢，希望同学们珍惜机会，认真聆听。',
                '2026-11-16',
            ),
            (
                '芬兰积极教育专家莅临学部开展学术讲座并参访咨询中心',
                '2026年10月30日上午，芬兰副教授在学部213会议室作了学术讲座。'
                '截至2026年，她的学术成果包括60余项科学出版物和13项重大研究项目。',
                '2026-11-25',
            ),
        ]
        for title, body, pub in prose_false_cues:
            with self.subTest(title=title):
                res = analyzer.analyze({'title': title, 'body_text': body, 'published_at': pub}, COLLEGE)
                self.assertEqual(res['notice_kind'], 'report')
                self.assertIsNone(res['deadline'])

        # Genuine explicit action cue within one short clause still matches BODY_UPCOMING_CUES -> upcoming
        genuine_cue = classify_notice_kind(
            '学术交流会安排',
            '请有意报名的同学于12月20日前提交材料，欢迎广大师生参加聆听。',
            COLLEGE,
            published_at='2026-12-08',
        )
        self.assertEqual(genuine_cue, 'upcoming')

    def test_empty_openai_base_url_env_defaults_to_official_endpoint(self):
        with patch.dict(os.environ, {'OPENAI_API_KEY': 'sk-test-key', 'OPENAI_BASE_URL': '', 'OPENAI_PROXY': ''}):
            analyzer = Analyzer({})
            try:
                self.assertIsNotNone(analyzer.client)
                self.assertEqual(str(analyzer.client.base_url).rstrip('/'), 'https://api.openai.com/v1')
            finally:
                analyzer.close()

        with patch.dict(os.environ, {'OPENAI_API_KEY': 'sk-test-key', 'OPENAI_BASE_URL': '  https://example.invalid/v1  ', 'OPENAI_PROXY': ''}):
            analyzer = Analyzer({})
            try:
                self.assertIsNotNone(analyzer.client)
                self.assertEqual(str(analyzer.client.base_url).rstrip('/'), 'https://example.invalid/v1')
            finally:
                analyzer.close()

    def test_ai_relevance_guardrails_and_web_report_retention(self):
        client = Mock()
        create = client.chat.completions.create
        profile = {'身份': '西南大学本科生', '学院': '计算机与信息科学学院 / 软件学院'}
        analyzer = Analyzer(profile, client)

        # 1) External college graduate thesis defense scored 85 by AI must be clamped <= 35 and kept on web
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 85, 'audience': '硕士研究生',
            'category': '教务培养', 'notice_kind': 'upcoming', 'deadline': '2026-12-13 09:00',
            'summary': '动物医学院硕士论文答辩安排。', 'reason': '有时间地点',
        })))]
        ext_grad = analyzer.analyze(
            {'title': '动物医学院2026年秋季学期研究生学位论文答辩安排公告', 'body_text': '硕士学位论文答辩安排'},
            {'id': 'college-dwyx', 'type': 'college', 'name': '动物医学院', 'college': '动物医学院'},
        )
        self.assertTrue(ext_grad['is_notice'])
        self.assertLessEqual(ext_grad['relevance_score'], 35)

        # 2) External college non-open-audience publicity notice clamped <= 45
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 80, 'audience': '院内师生',
            'category': '教务培养', 'notice_kind': 'publicity', 'deadline': '2026-12-10',
            'summary': '园艺园林学院规划教材推荐公示。', 'reason': '学院公示',
        })))]
        ext_pub = analyzer.analyze(
            {'title': '园艺园林学院关于“十五五”本科校级规划教材推荐公示', 'body_text': '学院评审结果公示'},
            {'id': 'college-yyyl', 'type': 'college', 'name': '园艺园林学院', 'college': '园艺园林学院'},
        )
        self.assertTrue(ext_pub['is_notice'])
        self.assertLessEqual(ext_pub['relevance_score'], 45)

        # 3) Official college past report marked is_notice=False by AI stays is_notice=True on web, deadline=None, score <= 40
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': False, 'relevance_score': 65, 'audience': '',
            'category': '学生活动', 'notice_kind': 'report', 'deadline': '2026-12-01',
            'summary': '学院迎新晚会顺利举行。', 'reason': '事后报道',
        })))]
        web_report = analyzer.analyze(
            {'title': '文学院2026年迎新晚会圆满举办', 'body_text': '晚会顺利举办。'},
            COLLEGE,
        )
        self.assertTrue(web_report['is_notice'])
        self.assertIsNone(web_report['deadline'])
        self.assertLessEqual(web_report['relevance_score'], 40)

        # 4) Non-school/college sources (wechat, private IM with env toggle) still allow is_notice=False
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': False, 'relevance_score': 10, 'audience': '',
            'category': '其他', 'notice_kind': 'report', 'deadline': None,
            'summary': '', 'reason': '非通知',
        })))]
        self.assertFalse(analyzer.analyze({'title': '校园美景摄影展精选', 'body_text': '图集'}, WECHAT)['is_notice'])
        with patch.dict(os.environ, {'OPENAI_ALLOW_PRIVATE_IM': 'true'}):
            im_analyzer = Analyzer(profile, client)
            self.assertFalse(im_analyzer.analyze({'title': '闲聊', 'body_text': '谢谢老师辛苦啦，大家早点休息注意保暖！', 'work_notice': False}, DINGTALK_SOURCE)['is_notice'])

        # 5) Official school-wide undergraduate course selection retains 95 immediate score
        create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 95, 'audience': '全校本科生',
            'eligibility': 'matches', 'eligibility_quote': '2026级全日制本科学生', 'action_status': 'open',
            'category': '教务培养', 'notice_kind': 'upcoming', 'deadline': '2026-12-11 12:00',
            'summary': '2026级本科生需于12月11日前完成体育选课。', 'reason': '核心教务',
        })))]
        ugs = Analyzer({**profile, '入学年级': '2026级'}, client).analyze(
            {'title': '关于2026级全日制本科学生大学体育选课的通知', 'body_text': '请按时选课。'},
            {'id': 'swu-ugs', 'type': 'school', 'name': '本科生院'},
        )
        self.assertTrue(ugs['is_notice'])
        self.assertEqual(ugs['relevance_score'], 95)

    def test_audience_wording_with_local_rules(self):
        profile = {'身份': '西南大学本科生'}
        for body in ('全校本科生均可报名。', '西南大学全体本科生均可报名。',
                     '欢迎全校在校全日制本科生报名。', '全校（含荣昌校区）同学均可参赛。',
                     '我校所有本科生均可报名。', '竞赛不限专业，欢迎报名。',
                     '面向全校本科生；指导教师仅限在职教师参与。',
                     '参赛对象：教师和研究生，全校本科生亦可参加。'):
            with self.subTest(body=body):
                result = analyze_rules({'title': '数学建模竞赛报名', 'body_text': body}, COLLEGE, profile)
                self.assertGreaterEqual(result['relevance_score'], 50)
        for source in (COLLEGE, {'id': 'swu-ugs', 'type': 'school'}):
            for body in ('全校教职工均可报名。', '请全校教师和研究生参加。',
                         '面向全校学生的项目，申报对象为在职教师。'):
                with self.subTest(source=source, body=body):
                    result = analyze_rules({'title': '教学竞赛报名', 'body_text': body}, source, profile)
                    self.assertLess(result['relevance_score'], 50)

    def test_source_backed_eligibility_controls_reminder_band(self):
        client = Mock()
        analyzer = Analyzer({'身份': '本科生', '学院': '计信学院', 'immediate_score': 76}, client)
        for body, eligibility, quote, status, score in (
            ('校内任何专业的同学均可组队。', 'matches', '校内任何专业的同学均可组队', 'open', 94),
            ('本学院学生及全校有兴趣的同学可参加。', 'matches', '本学院学生及全校有兴趣的同学可参加', 'open', 94),
            ('各位本科生同学，专项组限二年级以上。', 'conditional', '专项组限二年级以上', 'open', 45),
            ('2024级本科生均可报名。', 'matches', '2024级本科生均可报名', 'open', 45),
            ('全校本科生可报名，专项组限二年级以上。', 'conditional', '专项组限二年级以上', 'open', 75),
            ('专项组限二年级以上。', 'excluded', '专项组限二年级以上', 'open', 35),
            ('全校本科生可报名。', 'excluded', '', 'open', 35),
            ('校内任何专业的同学均可组队。', 'matches', '校内任何专业的同学均可组队', 'informational', 75),
            ('校内任何专业的同学均可组队。', 'matches', '校内任何专业的同学均可组队', 'closed', 35),
            ('本科生同学可组队。', 'matches', '所有专业都可报名', 'open', 45),
            ('校内任何专业的同学均可组队。', 'matches', '所有专业都可报名', 'open', 75),
            ('对象：全校（含荣昌校区）本科生。', 'matches', '对象:全校(含荣昌校区)本科生', 'open', 94),
            ('“全校本科生”均可报名。', 'matches', '"全校本科生"均可报名', 'open', 94),
            ('参赛对象：教师和研究生，全校本科生亦可参加。', 'matches', '参赛对象：教师和研究生，全校本科生亦可参加', 'open', 94),
        ):
            with self.subTest(eligibility=eligibility, quote=quote, status=status):
                payload = {'is_notice': True, 'relevance_score': 94, 'notice_kind': 'upcoming',
                           'eligibility': eligibility, 'eligibility_quote': quote, 'action_status': status}
                client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
                result = analyzer.analyze({'title': '竞赛通知', 'body_text': body}, COLLEGE)
                self.assertEqual(result['relevance_score'], score)

    def test_institutional_and_group_deadlines_are_not_personal_countdowns(self):
        client = Mock()
        analyzer = Analyzer({'身份': '本科生'}, client)
        for scope, body, quote in (
            ('organization', '各学院于12月7日前报送材料。', '各学院于12月7日前报送材料'),
            ('multiple_groups', '四级9时停止入场，六级15时停止入场。', '四级9时停止入场'),
            ('reader', '请向所在学院咨询申请时间。', '12月7日前由学生申请'),
            ('reader', '申请人于12月8日前提交。', '申请人于12月8日前提交'),
            ('reader', '申请人可向所在学院咨询。', '申请人可向所在学院咨询'),
            ('reader', '申请人于12月7日08:00前提交。', '申请人于12月7日08:00前提交'),
            ('reader', '各学院于12月7日前报送材料。', '各学院于12月7日前报送材料'),
            ('reader', '四级考生12月7日9:00前入场，六级考生12月7日15:00前入场。', '四级考生12月7日9:00前入场'),
        ):
            with self.subTest(scope=scope):
                payload = {'is_notice': True, 'relevance_score': 80, 'deadline': '2026-12-07',
                           'deadline_scope': scope, 'deadline_quote': quote, 'summary': body}
                client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
                result = analyzer.analyze({'title': '工作安排通知', 'body_text': body, 'published_at': '2026-12-01'},
                                          COLLEGE)
                self.assertIsNone(result['deadline'])
                self.assertEqual(result['summary'], body)

    def test_ai_reader_deadline_accepts_source_time_and_rollover(self):
        client = Mock()
        analyzer = Analyzer({'身份': '本科生'}, client)
        for quote, returned, stored in (
            ('12月7日24:00前提交', '2026-12-07 24:00', '2026-12-07 23:59'),
            ('报名时间为2026年12月28日—1月5日17:00', '2027-01-05 17:00', '2027-01-05 17:00'),
            ('12月7日09:00前提交', '2026-12-07 15:00', None),
            ('12月7日09:00前提交', '2027-12-07 09:00', None),
        ):
            with self.subTest(quote=quote, returned=returned):
                payload = {'is_notice': True, 'relevance_score': 80, 'deadline': returned,
                           'deadline_scope': 'reader', 'deadline_quote': quote}
                client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
                result = analyzer.analyze({'title': '报名通知', 'body_text': quote, 'published_at': '2026-12-01'},
                                          COLLEGE)
                self.assertEqual(result['deadline'], stored)

    def test_deadline_reads_chinese_clock_formats(self):
        for wording, expected in (
            ('下午17:00', '17:00'), ('中午12:00', '12:00'), ('（周二）17:00', '17:00'),
            ('17时', '17:00'), ('17时30分', '17:30'), ('24时', '23:59'), ('17点', '17:00'),
            ('（星期二）下午5点30分', '17:30'), ('晚上7点', '19:00'), ('9:0 0', '09:00'),
            ('中午11:30', '11:30'), ('中午2点', '14:00'), ('下午5点钟', '17:00'),
        ):
            body = f'申请人须于12月15日{wording}前提交。'
            deadline = f'2026-12-15 {expected}'
            result = {'deadline': deadline, 'deadline_scope': 'reader', 'deadline_quote': body}
            with self.subTest(wording=wording):
                self.assertEqual(reader_deadline(result, body, '2026-12-01'), deadline)
                self.assertEqual(extract_deadline(body, '2026-12-01'), deadline)

    def test_reader_deadline_checks_the_quote_in_its_original_context(self):
        for body, quote, returned, published, expected in (
            ('各学院须于12月7日前报送材料。', '12月7日前报送材料', '2026-12-07', '2026-12-01', None),
            ('各学院须于本周五前报送材料。', '本周五前报送材料', '2026-12-04', '2026-12-01', None),
            ('请学生在本周五前报名。', '本周五前报名', '2026-12-04', None, None),
            ('请学生在本周五前报名。', '本周五前报名', '2026-12-04', '2026-12-01', '2026-12-04'),
            ('报名截止（北京时间）：12月7日17：00。', '报名截止(北京时间):12月7日17:00', '2026-12-07 17:00',
             '2026-12-01', '2026-12-07 17:00'),
            ('“报名截止”：12月7日。', '"报名截止":12月7日', '2026-12-07', '2026-12-01', '2026-12-07'),
            ('报名截止……12月7日。', '报名截止……12月7日', '2026-12-07', '2026-12-01', '2026-12-07'),
            ('报名截止尚未确定。12月7日开会。', '报名截止……12月7日', '2026-12-07', '2026-12-01', None),
            ('请申请人在 1 2 月 7 日前提交。', '12月7日前提交', '2026-12-07', '2026-12-01', '2026-12-07'),
            ('请申请人在 12 月 1 5 日前提交。', '12月15日前提交', '2026-12-15', '2026-12-01', '2026-12-15'),
            ('报名截止时间为12月17日。', '12月1', '2026-12-01', '2026-12-01', None),
            ('各学院通知2024级本科生于12月5日前报名。', '12月5日前报名', '2026-12-05', '2026-12-01', '2026-12-05'),
        ):
            with self.subTest(body=body, published=published):
                result = {'deadline': returned, 'deadline_scope': 'reader', 'deadline_quote': quote}
                self.assertEqual(reader_deadline(result, body, published), expected)

    def test_exam_entry_times_do_not_hide_the_registration_deadline(self):
        entry = '12月12日四级9:00前入场，六级15:00前入场。'
        registration = '9月25日17:00报名截止。'
        body = entry + registration
        published = '2026-09-01'
        result = {'deadline': '2026-09-25 17:00', 'deadline_scope': 'reader', 'deadline_quote': registration}
        self.assertEqual(reader_deadline(result, body, published), '2026-09-25 17:00')
        self.assertEqual(extract_deadline(body, published, student_deadline=True), '2026-09-25 17:00')

    def test_local_rules_skip_department_submission_and_keep_student_deadline(self):
        profile = {'身份': '西南大学本科生'}
        source = {'id': 'swu-xsc', 'type': 'school'}
        record = {
            'title': '关于开展筑梦奖学金项目的通知',
            'body_text': '符合条件的学生向所在学院提交申请。请各学院（部）在12月7日前报送评审材料。',
            'published_at': '2026-12-01',
        }
        self.assertIsNone(analyze_rules(record, source, profile)['deadline'])
        record['body_text'] += '申请人须于12月5日前提交申请表。'
        self.assertEqual(analyze_rules(record, source, profile)['deadline'], '2026-12-05')
        for body, expected in (
            ('各学院完成资格审核，并于12月7日前报送材料。', None),
            ('各学院应通知学生于12月5日前提交申请，材料统一报送学校。', '2026-12-05'),
            ('各学院于12月3日前通知本科生。学生于12月10日前完成报名。', '2026-12-10'),
            ('各学院通知2024级本科生于12月5日前报名。', '2026-12-05'),
            ('四级考生12月12日9:00前入场，六级考生12月12日15:00前入场。', None),
        ):
            with self.subTest(body=body):
                self.assertEqual(analyze_rules({**record, 'body_text': body}, source, profile)['deadline'], expected)

    def test_missing_record_bypasses_school_override_and_openai(self):
        client = Mock()
        analyzer = Analyzer({'身份': '本科生'}, client)
        school = {'id': 'swu-main', 'type': 'school', 'name': '西南大学'}
        for src in (school, COLLEGE):
            res = analyzer.analyze({'title': '关于重要通知', 'body_text': '正文', 'missing': True}, src)
            self.assertFalse(res['is_notice'])
            self.assertEqual(0, res['relevance_score'])
            self.assertEqual('原文不存在或已删除', res['ai_reason'])
        client.chat.completions.create.assert_not_called()

    def test_extract_deadline_decimal_guards_year_poisoning_and_2400(self):
        self.assertIsNone(extract_deadline('加1.5-2.5分，绩点达到3.2-3.8，平均绩点3.5。', '2026-12-01'))
        self.assertIsNone(extract_deadline('版本3.14159，要求达到3.2-3.8。', '2026-12-01'))
        self.assertEqual(
            '2026-12-15',
            extract_deadline('绩点达到3.2-3.8且加1.5-2.5分者，请于12月15日前提交材料。', '2026-12-01'),
        )
        self.assertEqual(
            '2026-12-15',
            extract_deadline('根据2024年5月1日发布的管理办法规定。请各位同学于12月15日前提交申请。', '2026-12-01'),
        )
        self.assertEqual(
            '2026-12-15 23:59',
            extract_deadline('请于2026年12月15日24:00前完成提交。', '2026-12-01'),
        )
        self.assertEqual('2026-12-15 23:59', normalize_deadline('2026-12-15 24:00'))

    def test_analyze_rules_guardrails_salutations_and_ai_summary_trim(self):
        grad_record = {'title': '2026年博士研究生申请-考核招生细则', 'body_text': '请按时提交材料。'}
        ext_res = analyze_rules(grad_record, COLLEGE, profile={'身份': '西南大学本科生'})
        self.assertLessEqual(ext_res['relevance_score'], 35)
        proc_res = analyze_rules({'title': '实验设备招标公告', 'body_text': '公开招标。'}, {'id': 'swu-ugs', 'type': 'school', 'name': '本科生院'})
        self.assertLessEqual(proc_res['relevance_score'], 15)

        for raw, expected in (
            ('各学院（部）、各有关单位：请按时组织申报。', '请按时组织申报。'),
            ('各位老师、各位同学：请查收日程安排。', '请查收日程安排。'),
            ('全院本科生：请于本周五前填报。', '请于本周五前填报。'),
            ('亲爱的2026级同学们：欢迎加入西南大学。', '欢迎加入西南大学。'),
        ):
            self.assertEqual(expected, clean_excerpt(raw))

        client = Mock()
        long_summary = '各学院：' + ('全校本科生须于十二月十五日前完成系统信息核对并提交相关证明材料' * 3)
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 88, 'audience': '全校本科生',
            'category': '教务培养', 'notice_kind': 'upcoming', 'deadline': None,
            'summary': long_summary, 'reason': '重要',
        })))]
        ai_res = Analyzer({'身份': '本科生'}, client).analyze(
            {'title': '关于信息核对的通知', 'body_text': '请于12月15日前完成核对。'},
            {'id': 'swu-ugs', 'type': 'school', 'name': '本科生院'},
        )
        self.assertLessEqual(len(ai_res['summary']), 80)
        self.assertTrue(ai_res['summary'].endswith('…'))
        self.assertFalse(ai_res['summary'].startswith('各学院：'))



    def test_elided_months_and_word_split_years(self):
        for body, expected in (
            ('报名时间：12月19日至20日。', '2026-12-20'),
            ('报名时间：12月19日—20日。', '2026-12-20'),
            ('选课时间：12月19-20日。', '2026-12-20'),
            ('填报时间：2026年12月10日至16日。', '2026-12-16'),
            ('公示时间：202 6 年 12 月 10 日至16日。', '2026-12-16'),
            ('报名截至20 26 年 12 月 16 日。', '2026-12-16'),
        ):
            with self.subTest(body=body):
                self.assertEqual(extract_deadline(body, '2026-12-01'), expected)
                result = {'deadline': expected, 'deadline_scope': 'reader', 'deadline_quote': body}
                self.assertEqual(reader_deadline(result, body, '2026-12-01'), expected)
        body = '12月19日、20日下午接受现场办理。'
        for day in (19, 20):
            result = {'deadline': f'2026-12-{day}', 'deadline_scope': 'reader', 'deadline_quote': body}
            self.assertEqual(reader_deadline(result, body, '2026-12-01'), result['deadline'])

    def test_same_day_clock_intervals_and_normalized_quotes(self):
        cases = (
            ('14:30-17:30', '14:30', '17:30'),
            ('14:00至18:00', '14:00', '18:00'),
            ('8:30——17:00', '08:30', '17:00'),
            ('下午2点至5点', '14:00', '17:00'),
        )
        for clocks, start, end in cases:
            body = f'报名时间：12月19日 {clocks}。'
            with self.subTest(clocks=clocks):
                self.assertEqual(extract_deadline(body, '2026-12-01'), f'2026-12-19 {end}')
                for clock in (start, end):
                    expected = f'2026-12-19 {clock}'
                    result = {'deadline': expected, 'deadline_scope': 'reader', 'deadline_quote': body.replace('——', '—')}
                    self.assertEqual(reader_deadline(result, body, '2026-12-01'), expected)
        self.assertIsNone(extract_deadline('报名时段为14:30-17:30。', '2026-12-01'))
        self.assertIsNone(reader_deadline(
            {'deadline': '2026-12-07', 'deadline_scope': 'reader', 'deadline_quote': '12月7日'},
            '12月7日08:00前提交。', '2026-12-01',
        ))

    def test_rule_schedules_stay_separate_from_hard_deadlines(self):
        for body, expected in (
            ('12月19日至20日下午面试，报名表须于面试时提交。', '2026-12-19'),
            ('面试安排：12月19日、20日下午。', '2026-12-19'),
            ('讲座时间：202 6 年 12 月 16 日14:30-17:30。', '2026-12-16 14:30'),
            ('活动时间：12月19日—20日。', '2026-12-19'),
            ('答辩安排：12月19日 8:30—17:00。', '2026-12-19 08:30'),
            ('展览将于12月19日举办。', '2026-12-19'),
            ('时间：12月19日下午2点。', '2026-12-19 14:00'),
        ):
            with self.subTest(body=body):
                result = analyze_rules({'title': '关于活动安排的通知', 'body_text': body, 'published_at': '2026-12-12'}, COLLEGE)
                self.assertEqual(result.get('event_date'), expected)
                self.assertIsNone(result['deadline'])
        record = {'title': '讲座通知', 'body_text': '12月10日举行讲座。', 'published_at': '2026-12-12'}
        self.assertIsNone(analyze_rules(record, COLLEGE).get('event_date'))
        record = {'title': '面试通知', 'body_text': '报名截至12月18日17:00。12月19日下午面试。', 'published_at': '2026-12-12'}
        result = analyze_rules(record, COLLEGE)
        self.assertEqual(result['deadline'], '2026-12-18 17:00')
        self.assertIsNone(result.get('event_date'))

        record = {'title': '学术论坛', 'body_text': '讲座将于12月19日下午2点举行。', 'published_at': '2026-12-12'}
        result = analyze_rules(record, COLLEGE)
        self.assertEqual(result['notice_kind'], 'upcoming')
        self.assertEqual(result.get('event_date'), '2026-12-19 14:00')
        record = {'title': '讲座通知', 'body_text': '讲座时间：12月12日08:00。', 'published_at': '2026-12-12T10:30:00+08:00'}
        self.assertIsNone(analyze_rules(record, COLLEGE).get('event_date'))
        record['published_at'] = '2026-12-12'
        self.assertEqual(analyze_rules(record, COLLEGE).get('event_date'), '2026-12-12 08:00')

    def test_ai_event_dates_are_grounded_and_report_dates_are_cleared(self):
        client = Mock()
        record = {'title': '讲座通知', 'body_text': '讲座时间：12月16日下午2点——5点。12月19日17:00前提交反馈。', 'published_at': '2026-12-12'}
        analyzer = Analyzer({}, client)
        for kind, quoted, proposed, expected in (
            ('upcoming', '讲座时间：12月16日下午2点—5点', '2026-12-16 14:00', '2026-12-16 14:00'),
            ('upcoming', '讲座时间：12月16日下午2点——5点', '2026-12-16 17:00', None),
            ('upcoming', '讲座时间：12月16日下午2点——5点', '2026-12-17 14:00', None),
            ('upcoming', '伪造引文：12月16日下午2点——5点', '2026-12-16 14:00', None),
            ('upcoming', '12月19日17:00前提交反馈', '2026-12-19 17:00', None),
            ('report', '讲座时间：12月16日下午2点——5点', '2026-12-16 14:00', None),
        ):
            with self.subTest(kind=kind, quoted=quoted, proposed=proposed):
                payload = {'is_notice': True, 'relevance_score': 70, 'notice_kind': kind,
                           'event_date': proposed, 'event_date_quote': quoted}
                client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
                result = analyzer.analyze(record, COLLEGE)
                self.assertEqual(result.get('event_date'), expected)
                self.assertNotIn('event_date_quote', result)
        payload = {'is_notice': True, 'relevance_score': 70, 'notice_kind': 'upcoming',
                   'deadline': '2026-12-19 17:00', 'deadline_scope': 'reader',
                   'deadline_quote': '12月19日17:00前提交反馈',
                   'event_date': '2026-12-16 14:00', 'event_date_quote': '讲座时间：12月16日下午2点——5点'}
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
        result = analyzer.analyze(record, COLLEGE)
        self.assertEqual(result['deadline'], '2026-12-19 17:00')
        self.assertEqual(result['event_date'], '2026-12-16 14:00')
        payload.update(deadline='2026-12-16 14:00', deadline_quote='讲座时间：12月16日下午2点——5点')
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
        self.assertIsNone(analyzer.analyze(record, COLLEGE)['deadline'])

        schema = client.chat.completions.create.call_args.kwargs['response_format']['json_schema']['schema']
        self.assertTrue({'event_date', 'event_date_quote', 'audience_profile'} <= set(schema['required']))

    def test_audience_profile_is_public_and_independent_of_owner_profile(self):
        record = {'title': '讲座通知', 'body_text': '面向全校2024级硕士研究生开放。参加对象为北碚校区学生。', 'published_at': '2026-12-12'}
        expected = {'scope': 'school', 'roles': ['master'], 'grades': ['2024'], 'campuses': ['beibei']}
        for profile in ({'身份': '本科生'}, {'身份': '博士研究生'}):
            result = analyze_rules(record, COLLEGE, profile)
            self.assertEqual(result.get('audience_profile'), expected)
        for source, metadata in ((CAMPUS, {}), (DINGTALK_SOURCE, {}), (FEISHU_SOURCE, {}), (COLLEGE, {'detail_pending': True})):
            result = analyze_rules({**record, **metadata}, source)
            self.assertIsNone(result.get('audience_profile'))
            self.assertIsNone(result.get('event_date'))
        restricted = {**record, 'body_text': '仅限本学院2024级博士研究生报名。'}
        client = Mock()
        reported = {'scope': 'school', 'roles': ['phd', 'private-secret'], 'grades': ['no-year', '2024'],
                    'campuses': ['secret'], 'owner_profile': 'secret'}
        payload = {'is_notice': True, 'relevance_score': 70, 'notice_kind': 'upcoming', 'audience_profile': reported}
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps(payload)))]
        result = Analyzer({}, client).analyze(restricted, COLLEGE)
        self.assertEqual(result.get('audience_profile'),
                         {'scope': 'college', 'roles': ['phd'], 'grades': ['2024'], 'campuses': []})


    def test_rule_schoolwide_audience_does_not_invent_an_undergraduate_restriction(self):
        result = analyze_rules({
            'title': '校园讲座通知',
            'body_text': '面向全校学生开放。讲座时间：12月16日14:00。',
            'published_at': '2026-12-12',
        }, COLLEGE)
        self.assertEqual(result['audience_profile']['scope'], 'school')
        self.assertEqual(result['audience_profile']['roles'], [])
        self.assertEqual(result['audience'], '全校开放')


    def test_explicit_cross_college_phrases_are_schoolwide(self):
        for phrase in ('全校公开', '全校开放', '面向我校师生'):
            with self.subTest(phrase=phrase):
                result = analyze_rules({'title': '讲座通知', 'body_text': phrase}, COLLEGE)
                self.assertEqual(result['audience_profile']['scope'], 'school')

    def test_audience_grade_ranges_include_intermediate_cohorts(self):
        for grades, expected in (
            ('2023至2025级', ['2023', '2024', '2025']),
            ('2023、2025级', ['2023', '2025']),
        ):
            with self.subTest(grades=grades):
                result = analyze_rules({
                    'title': '讲座通知', 'body_text': f'对象：{grades}硕士研究生',
                }, COLLEGE)
                self.assertEqual(result['audience_profile']['grades'], expected)


    def test_event_titles_ground_explicit_occurrences_in_body(self):
        for title, body in (
            ('学术讲座预告', '将于12月19日14:30在报告厅举行。'),
            ('关于硕士论文答辩的通知', '安排如下：12月19日14:30。'),
        ):
            with self.subTest(title=title):
                record = {'title': title, 'body_text': body, 'published_at': '2026-12-12'}
                result = analyze_rules(record, COLLEGE)
                self.assertIsNone(result['deadline'])
                self.assertEqual(result['event_date'], '2026-12-19 14:30')
                self.assertEqual(grounded_event_date({
                    'notice_kind': 'upcoming', 'event_date': '2026-12-19 14:30',
                    'event_date_quote': body,
                }, title + '\n' + body, record['published_at']), '2026-12-19 14:30')

        registration = analyze_rules({
            'title': '学术讲座预告', 'body_text': '报名将于12月16日14:30开始。',
            'published_at': '2026-12-12',
        }, COLLEGE)
        self.assertIsNone(registration['event_date'])
        self.assertIsNone(registration['deadline'])

    def test_publicity_period_produces_a_hard_deadline(self):
        result = analyze_rules({
            'title': '关于推荐名单的公示', 'body_text': '公示期为12月19日至20日。',
            'published_at': '2026-12-12',
        }, COLLEGE)
        self.assertEqual(result['deadline'], '2026-12-20')
        self.assertIsNone(result['event_date'])


    def test_cross_college_audience_excludes_the_event_venue(self):
        result = analyze_rules({
            'title': '讲座通知',
            'body_text': '各学院研究生均可报名。活动地点：荣昌校区。讲座时间：12月16日14:00。',
            'published_at': '2026-12-12',
        }, COLLEGE)
        self.assertEqual(result['audience_profile'],
                         {'scope': 'school', 'roles': ['master', 'phd'], 'grades': [], 'campuses': []})

    def test_review_common_hard_deadlines_survive_ai_and_rules(self):
        for body, expected in (
            ('公示时间（公示期不少于3个自然日）：2026年12月11日至2026年12月13日。', '2026-12-13'),
            ('公示期为5个工作日（2026年12月11日至17日）。', '2026-12-17'),
            ('公示至12月14日。', '2026-12-14'),
            ('网上报名及缴费至2026年12月15日。', '2026-12-15'),
            ('请于12月15日17:00之前提交材料。', '2026-12-15 17:00'),
            ('请于2026年12月15日（含）前完成网上申报。', '2026-12-15'),
        ):
            with self.subTest(body=body):
                record = {'title': '学校通知', 'body_text': body, 'published_at': '2026-12-11'}
                output = {
                    'is_notice': True, 'relevance_score': 70, 'notice_kind': 'upcoming',
                    'deadline_scope': 'reader', 'deadline': expected, 'deadline_quote': body,
                }
                client = Mock()
                client.chat.completions.create.return_value.choices = [
                    Mock(message=Mock(content=json.dumps(output))),
                ]
                self.assertEqual(Analyzer({}, client).analyze(record, COLLEGE)['deadline'], expected)
                self.assertEqual(analyze_rules(record, COLLEGE)['deadline'], expected)

    def test_review_hard_deadline_excludes_event_and_entry_contexts(self):
        for body, date_value in (
            ('面试时间：12月19日至20日下午。', '2026-12-20'),
            ('考生须在12月15日17:00之前入场。', '2026-12-15 17:00'),
            ('请于12月15日（含）前签到。', '2026-12-15'),
            ('入场截止时间：12月15日17:00。', '2026-12-15 17:00'),
            ('讲座将于12月19日举行。', '2026-12-19'),
        ):
            with self.subTest(body=body):
                self.assertIsNone(reader_deadline({
                    'deadline_scope': 'reader', 'deadline': date_value, 'deadline_quote': body,
                }, body, '2026-12-11', hard_only=True))
                self.assertIsNone(extract_deadline(body, '2026-12-11', hard_only=True))

    def test_review_event_dates_use_headings_venues_and_all_cited_starts(self):
        title = '西南大学图书馆寒假勤工助学岗位招募'
        for body, expected in (
            ('二、面试安排\n时间：2026年12月19日至20日下午14:30-17:30，地点：中心图书馆负一楼', '2026-12-19'),
            ('面试安排如下：北碚校区，12月19日至20日下午，报名表须于面试时提交。', '2026-12-19'),
            ('面试时间：12月19日14:30。答辩时间：12月21日09:00。', '2026-12-21 09:00'),
        ):
            with self.subTest(body=body):
                self.assertEqual(grounded_event_date({
                    'notice_kind': 'upcoming', 'event_date': expected, 'event_date_quote': body,
                }, title + '\n' + body, '2026-12-11'), expected)

    def test_strict_schema_prompt_cache_key_reasoning_and_usage_stats(self):
        client = Mock()
        output = {
            'is_notice': True, 'relevance_score': 80, 'audience': '全校本科生',
            'category': '教务培养', 'notice_kind': 'upcoming', 'deadline': None,
            'deadline_scope': 'unknown', 'deadline_quote': '',
            'event_date': None, 'event_date_quote': '',
            'audience_profile': {'scope': 'school', 'roles': ['undergrad'], 'grades': [], 'campuses': []},
            'eligibility': 'matches', 'eligibility_quote': '全校本科生',
            'action_status': 'open', 'summary': '全校本科生请关注最新通知安排。', 'reason': '全校开放',
        }
        usage_one = Mock(prompt_tokens=2600, prompt_tokens_details=Mock(cached_tokens=0))
        usage_two = Mock(prompt_tokens=2700, prompt_tokens_details=Mock(cached_tokens=2432))
        client.chat.completions.create.side_effect = [
            Mock(choices=[Mock(message=Mock(content=json.dumps(output)))], usage=usage_one),
            Mock(choices=[Mock(message=Mock(content=json.dumps(output)))], usage=usage_two),
        ]

        with patch.dict(os.environ, {'OPENAI_PROMPT_CACHE_KEY': '', 'OPENAI_REASONING_EFFORT': 'low'}):
            analyzer_a = Analyzer({'身份': '本科生', '学院': '计信学院'}, client)
            analyzer_b = Analyzer({'学院': '计信学院', '身份': '本科生'}, client)
            self.assertEqual(analyzer_a.prompt, analyzer_b.prompt)
            self.assertEqual(analyzer_a.prompt_cache_key, analyzer_b.prompt_cache_key)
            self.assertTrue(analyzer_a.prompt_cache_key.startswith('swu-notice-'))

            analyzer_a.analyze({'title': '通知一', 'body_text': '全校本科生均可参加。', 'published_at': '2026-12-11'}, COLLEGE)
            analyzer_a.analyze({'title': '通知二', 'body_text': '全校本科生均可参加。', 'published_at': '2026-12-11'}, COLLEGE)

        kwargs = client.chat.completions.create.call_args.kwargs
        self.assertEqual(kwargs['prompt_cache_key'], analyzer_a.prompt_cache_key)
        self.assertEqual(kwargs['reasoning_effort'], 'low')
        ap_schema = kwargs['response_format']['json_schema']['schema']['properties']['audience_profile']
        self.assertNotIn('type', ap_schema)
        self.assertEqual([branch['type'] for branch in ap_schema['anyOf']], ['object', 'null'])
        self.assertFalse(ap_schema['anyOf'][0]['additionalProperties'])
        self.assertEqual(analyzer_a.cache_stats(), {
            'requests': 2,
            'prompt_tokens': 5300,
            'cached_tokens': 2432,
            'hit_rate': round(2432 / 5300, 4),
        })

        client_off = Mock()
        client_off.chat.completions.create.return_value = Mock(
            choices=[Mock(message=Mock(content=json.dumps(output)))],
        )
        with patch.dict(os.environ, {'OPENAI_PROMPT_CACHE_KEY': 'off', 'OPENAI_REASONING_EFFORT': ''}):
            analyzer_off = Analyzer({}, client_off)
            self.assertIsNone(analyzer_off.prompt_cache_key)
            analyzer_off.analyze({'title': '通知三', 'body_text': '全校本科生均可参加。', 'published_at': '2026-12-11'}, COLLEGE)
        off_kwargs = client_off.chat.completions.create.call_args.kwargs
        self.assertNotIn('prompt_cache_key', off_kwargs)
        self.assertNotIn('reasoning_effort', off_kwargs)
        self.assertEqual(analyzer_off.cache_stats(), {'requests': 1, 'prompt_tokens': 0, 'cached_tokens': 0, 'hit_rate': 0.0})

    def test_custom_timeout_configure_client(self):
        with patch.dict(os.environ, {
            'OPENAI_API_KEY': 'sk-test-key',
            'OPENAI_BASE_URL': 'https://api.example.org/v1',
            'OPENAI_PROXY': '',
            'OPENAI_TIMEOUT': '90',
        }):
            analyzer = Analyzer({})
            try:
                self.assertIsNotNone(analyzer.client)
                self.assertEqual(analyzer.timeout, 90.0)
            finally:
                analyzer.close()

    def test_school_scope_title_pattern_lifts_external_college_cap_in_rules_and_ai(self):
        ylpsy = {
            'id': 'college-ylpsy',
            'name': '袁隆平书院（创新创业学院）',
            'type': 'college',
            'college': '袁隆平书院',
            'school_scope_title_pattern': '西南大学|全校|创新创业|大创|中国国际大学生创新大赛|挑战杯|竞赛|众创空间',
        }
        profile = {'身份': '西南大学本科生', '学院': '计算机与信息科学学院 / 软件学院'}

        # Local rules lift <= 45 cap for school-wide innovation/competition titles
        open_rule = analyze_rules(
            {
                'title': '关于开展2026年中国国际大学生创新大赛西南大学校赛的通知',
                'body_text': '请各学院组织本科生按时报名参赛，报名截止2026年5月15日。',
                'published_at': '2026-04-01',
            },
            ylpsy,
            profile,
        )
        self.assertGreaterEqual(open_rule['relevance_score'], 50)
        self.assertEqual('school', open_rule['audience_profile']['scope'])

        # College-only exclusions keep the <= 45 cap
        closed_rule = analyze_rules(
            {
                'title': '关于开展2026年创新创业项目院内选拔的通知',
                'body_text': '仅限本院学生报名参加，请于5月15日前提交材料。',
                'published_at': '2026-04-01',
            },
            ylpsy,
            profile,
        )
        self.assertLessEqual(closed_rule['relevance_score'], 45)
        self.assertEqual('college', closed_rule['audience_profile']['scope'])

        # AI path also lifts <= 45 cap so urgent competition notices can reach immediate alert band (>= 80)
        client = Mock()
        client.chat.completions.create.return_value.choices = [Mock(message=Mock(content=json.dumps({
            'is_notice': True, 'relevance_score': 88, 'audience': '全校本科生',
            'eligibility': 'matches', 'eligibility_quote': '请各学院组织本科生按时报名参赛',
            'action_status': 'open', 'category': '学术科研', 'notice_kind': 'upcoming',
            'deadline': '2026-05-15', 'deadline_scope': 'reader',
            'deadline_quote': '报名截止2026年5月15日',
            'event_date': None, 'event_date_quote': '',
            'audience_profile': {'scope': 'school', 'roles': ['undergrad'], 'grades': [], 'campuses': []},
            'summary': '西南大学校赛启动，本科生须于5月15日前报名。', 'reason': '全校双创竞赛',
        })))]
        ai_res = Analyzer(profile, client).analyze(
            {
                'title': '关于开展2026年中国国际大学生创新大赛西南大学校赛的通知',
                'body_text': '请各学院组织本科生按时报名参赛，报名截止2026年5月15日。',
                'published_at': '2026-04-01',
            },
            ylpsy,
        )
        self.assertEqual(88, ai_res['relevance_score'])
        self.assertEqual('school', ai_res['audience_profile']['scope'])


if __name__ == '__main__':
    unittest.main()
