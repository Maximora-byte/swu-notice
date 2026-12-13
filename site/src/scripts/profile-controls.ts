import {
  CAMPUS_LABELS, PROFILE_STORAGE_KEY, ROLE_LABELS, canonicalCollege,
  gradeOptions, hasProfile, parseProfile, profileLabel,
  type ProfileRole, type UserProfile,
} from './profile';

export function matchesCollegeSearch(college: string, query: string) {
  const key = query.trim().toLowerCase().replace(/\s+/g, '');
  return college.toLowerCase().replace(/\s+/g, '').includes(key)
    || canonicalCollege(query.trim()) === college;
}

function loadProfile(): UserProfile {
  try {
    return parseProfile(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) ?? 'null'));
  } catch {
    return {};
  }
}

export function createProfileControls(categories: readonly string[], exampleCollege: string,
  onChange: (profile: UserProfile) => void, onSort: () => void) {
  const guide = document.querySelector<HTMLButtonElement>('#profile-toggle')!;
  const status = document.querySelector<HTMLElement>('#profile-state')!;
  const summary = document.querySelector<HTMLElement>('#profile-summary')!;
  const panel = document.querySelector<HTMLElement>('#profile-panel')!;
  const edit = document.querySelector<HTMLButtonElement>('#profile-edit')!;
  const role = document.querySelector<HTMLSelectElement>('#profile-role')!;
  const grade = document.querySelector<HTMLSelectElement>('#profile-grade')!;
  const campus = document.querySelector<HTMLSelectElement>('#profile-campus')!;
  const college = document.querySelector<HTMLSelectElement>('#profile-college')!;
  const collegeSearch = document.querySelector<HTMLInputElement>('#profile-college-search')!;
  const topicBox = document.querySelector<HTMLElement>('#profile-topics')!;
  let profile = loadProfile();
  let colleges: string[] = [];

  role.replaceChildren(new Option('不限', ''), ...Object.entries(ROLE_LABELS).map(([value, label]) => new Option(label, value)));
  campus.replaceChildren(new Option('不限', ''), ...Object.entries(CAMPUS_LABELS).map(([value, label]) => new Option(label, value)));
  const topics = categories.map((category) => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = category;
    const label = document.createElement('label');
    label.append(input, ' ' + category);
    topicBox.append(label);
    return input;
  });

  function renderGrades(selected = '') {
    const options = gradeOptions(role.value ? role.value as ProfileRole : undefined);
    grade.replaceChildren(new Option('不限', ''), ...options.map(({ value, label }) => new Option(label, value)));
    grade.value = options.some(({ value }) => value === selected) ? selected : '';
  }

  function renderColleges(selected = college.value) {
    const visible = colleges.filter((name) => matchesCollegeSearch(name, collegeSearch.value));
    if (selected && !visible.includes(selected)) visible.unshift(selected);
    college.replaceChildren(new Option(visible.length ? '不限' : '未找到匹配的学院', ''),
      ...visible.map((name) => new Option(name, name)));
    college.value = selected;
  }

  function renderStatus() {
    const saved = hasProfile(profile);
    guide.hidden = saved;
    status.hidden = !saved;
    summary.textContent = saved ? '我的画像：' + profileLabel(profile) : '';
  }

  function setOpen(open: boolean) {
    panel.hidden = !open;
    guide.setAttribute('aria-expanded', String(open));
    edit.setAttribute('aria-expanded', String(open));
    if (open) {
      role.value = profile.role ?? '';
      renderGrades(profile.grade);
      campus.value = profile.campus ?? '';
      collegeSearch.value = '';
      renderColleges(profile.college ?? '');
      for (const topic of topics) topic.checked = profile.topics?.includes(topic.value) ?? false;
      role.focus();
    } else {
      (hasProfile(profile) ? edit : guide).focus();
    }
  }

  function save(value: unknown) {
    profile = parseProfile(value);
    try {
      if (hasProfile(profile)) localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
      else localStorage.removeItem(PROFILE_STORAGE_KEY);
    } catch {
      // The current controls still work in memory when storage is unavailable.
    }
    renderStatus();
    setOpen(false);
    onChange(profile);
  }

  renderStatus();
  guide.addEventListener('click', () => setOpen(panel.hidden));
  edit.addEventListener('click', () => setOpen(panel.hidden));
  role.addEventListener('change', () => renderGrades(/^\d{4}$/.test(grade.value) ? grade.value : ''));
  collegeSearch.addEventListener('input', () => renderColleges());
  document.querySelector('#profile-sort')!.addEventListener('click', onSort);
  document.querySelector('#profile-clear')!.addEventListener('click', () => save({}));
  document.querySelector('#profile-example')!.addEventListener('click', () => save({
    role: 'master', college: exampleCollege, grade: '3', campus: 'beibei', topics: ['学术科研'],
  }));
  document.querySelector('#profile-save')!.addEventListener('click', () => save({
    role: role.value, grade: grade.value, college: college.value, campus: campus.value,
    topics: topics.filter((input) => input.checked).map((input) => input.value),
  }));
  document.querySelector('#profile-cancel')!.addEventListener('click', () => setOpen(false));

  return {
    get profile() { return profile; },
    setColleges(values: string[]) {
      colleges = values;
      if (!panel.hidden) renderColleges();
    },
  };
}
