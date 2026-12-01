/* =====================================================================
   admin.js — CDS Test Portal Admin Dashboard
   Full SPA logic: auth guard, navigation, API calls, rendering
   ===================================================================== */

'use strict';

// ── State ─────────────────────────────────────────────────────────────────────
const subpathMatch = window.location.pathname.match(/^(\/mock[^\/]*)/);
const API = subpathMatch ? `${subpathMatch[1]}/api/admin` : '/api/admin';
let token = null;
let adminUser = null;
// From /me: { role: 'admin' | 'hod', departments, has_student_account }. The
// server scopes every response by role; this only decides what to draw.
let access = null;
let currentSection = 'overview';
let charts = {};
let pages = { students: 1, allowlist: 1, attempts: 1, warnings: 1, questions: 1 };

// Chart.js needs literal colour values, so read the three theme colours off the
// stylesheet rather than re-declaring a palette that could drift from base.css.
const CHART = (() => {
    const css = getComputedStyle(document.documentElement);
    const read = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    return {
        surface: read('--surface', '#FFFFFF'),
        ink:     read('--ink', '#131316'),
        ink2:    read('--ink-2', '#5A5A61'),
        rule:    read('--rule', '#D3D3D8'),
        accent:  read('--accent', '#1A4FBF')
    };
})();

// ── Utility ───────────────────────────────────────────────────────────────────

function fmt(v, fallback = '—') {
    if (v === null || v === undefined || v === '') return fallback;
    return v;
}

// Scores arrive as MySQL DECIMALs (strings like "70.00") from the mock tables and
// as plain numbers from the legacy ones; render both the same way.
function fmtScore(v, fallback = '—') {
    if (v === null || v === undefined || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function fmtDate(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
    });
}

function fmtTime(sec) {
    if (!sec && sec !== 0) return '—';
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}m ${s}s`;
}

function escHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// A roster row's discipline badge, plus a second one for a dual major.
function disciplineBadges(row) {
    if (!row.discipline) return '—';
    const second = row.secondary_discipline
        ? ` <span class="badge badge-neutral" title="Second major">+ ${escHtml(row.secondary_discipline)}</span>`
        : '';
    return `<span class="badge badge-neutral">${escHtml(row.discipline)}</span>${second}`;
}

function truncate(str, max = 80) {
    if (!str) return '—';
    return str.length > max ? str.slice(0, max) + '…' : str;
}

async function apiFetch(endpoint, opts = {}) {
    const res = await fetch(`${API}${endpoint}`, {
        ...opts,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...(opts.headers || {})
        }
    });
    if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw Object.assign(new Error(data.message || 'API error'), { status: res.status });
    }
    return res.json();
}

function showToast(msg, type = 'success') {
    const c = document.getElementById('toastContainer');
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    c.appendChild(t);
    setTimeout(() => t.remove(), 4000);
}

// ── Auth Guard ────────────────────────────────────────────────────────────────

async function initAuth() {
    token = localStorage.getItem('token');
    const userRaw = localStorage.getItem('user');

    if (!token) {
        return showAccessWall('Sign-in required',
            'You must be signed in with an admin or head-of-department account to open this page.',
            true);
    }

    try {
        // Learn the role before drawing anything, so a head of department
        // never sees admin-only navigation, even for a moment.
        const [me, data] = await Promise.all([apiFetch('/me'), apiFetch('/overview')]);
        access = me;

        adminUser = userRaw ? JSON.parse(userRaw) : { name: me.name || 'Admin', email: me.email };
        setupApp();
        loadOverview(data); // pre-load with data we already fetched
    } catch (err) {
        if (err.status === 403) {
            return showAccessWall('Access denied',
                'Your account does not have admin or head-of-department access. Contact the portal administrator.',
                true);
        }
        if (err.status === 401) {
            localStorage.removeItem('token');
            localStorage.removeItem('user');
            return showAccessWall('Session expired',
                'Your session has expired. Please sign in again.',
                true);
        }
        return showAccessWall('Connection error',
            `Could not connect to the server: ${err.message}`, false);
    }
}

function showAccessWall(title, msg, showBtn) {
    document.getElementById('accessTitle').textContent = title;
    document.getElementById('accessMsg').textContent = msg;
    if (showBtn) {
        const btn = document.getElementById('accessAction');
        btn.style.display = 'inline-flex';
    }
    document.getElementById('accessWall').style.display = 'flex';
    document.getElementById('adminApp').style.display = 'none';
}

function setupApp() {
    applyRole();
    document.getElementById('accessWall').style.display = 'none';
    document.getElementById('adminApp').style.display = 'flex';

    // Fill admin info in sidebar
    const name = adminUser?.name || access?.name || 'Admin';
    document.getElementById('adminNameSidebar').textContent = name;
    document.getElementById('adminAvatarSidebar').textContent = name.charAt(0).toUpperCase();

    // Sidebar nav click
    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', () => {
            const sec = item.dataset.section;
            navigateTo(sec);
        });
    });

    // Logout
    document.getElementById('logoutBtn').addEventListener('click', () => {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        window.location.href = 'index.html';
    });

    // Refresh button
    document.getElementById('refreshBtn').addEventListener('click', () => {
        refreshCurrentSection();
    });

    // Enter anywhere in the roster filters re-runs the query.
    document.querySelectorAll('#section-students .filter-grid input').forEach(el => {
        el.addEventListener('keydown', e => { if (e.key === 'Enter') loadStudents(1); });
    });

    // Allow-list panel: submit adds or saves, Enter in the search box searches.
    document.getElementById('allowForm')?.addEventListener('submit', submitAllowForm);
    document.getElementById('allowSearch')?.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); loadAllowlist(1); }
    });
    resetAllowForm();

    // Departments panel (admin only; absent from the page for a HOD).
    document.getElementById('hodForm')?.addEventListener('submit', submitHodForm);
    // Admins panel (admin only; absent from the page for a HOD).
    document.getElementById('adminForm')?.addEventListener('submit', submitAdminForm);

    loadFilterOptions();

    // Below 960px the sidebar is off-canvas, so the topbar carries its toggle.
    document.getElementById('sidebarToggle')?.addEventListener('click', () => {
        document.getElementById('adminSidebar').classList.toggle('open');
    });

    // Load tests into dropdown filters
    loadTestsDropdown();
}

// A head of department gets the same console, minus the admin-only pages, with
// a banner saying whose students it covers. Hiding things here is cosmetic —
// the server scopes every response and refuses the admin-only routes anyway.
function applyRole() {
    if (!access.has_student_account) {
        document.getElementById('studentPortalLink')?.remove();
    }
    if (access.role !== 'hod') return;

    document.querySelectorAll('[data-admin-only]').forEach(el => el.remove());

    const depts = access.departments.join(', ');
    document.title = 'HOD Console | CDS Test Portal';
    document.getElementById('consoleLabel').textContent = 'HOD console';
    document.getElementById('adminRole').textContent = 'Head of department';

    const banner = document.getElementById('scopeBanner');
    banner.textContent = `Showing ${depts} only. Every list, figure and export here covers the students and ` +
        `mock tests of ${access.departments.length > 1 ? 'your departments' : 'your department'}.`;
    banner.style.display = 'block';

    // The stock placeholder names a department this HOD may not use.
    document.getElementById('allowDiscipline').placeholder = access.departments[0];

    sectionTitles.overview[1] = `${depts} at a glance`;
    sectionTitles.students[1] = 'Mock compliance across your department';
    sectionTitles.allowlist[1] = 'Who in your department may sign in to the portal';
    sectionTitles.tests[1] = "Test-level statistics for your department's students";
    sectionTitles.company[1] = "Company mock results of your department's students";
    document.getElementById('topbarSubtitle').textContent = sectionTitles.overview[1];
}

// ── Navigation ────────────────────────────────────────────────────────────────

const sectionTitles = {
    overview:  ['Overview',  'Real-time portal analytics'],
    students:  ['Students',  'Mock compliance across the whole roster'],
    allowlist: ['Allow list', 'Who is permitted to sign in to the portal'],
    company:   ['Company mocks', 'Roll-number-only mock tests with a fixed window'],
    departments: ['Departments & HODs', 'Who heads each department, and what their console covers'],
    admins:    ['Admins', 'Who has full access to this console'],
    demo:      ['Try a test', 'Sit any mock test as a student would'],
    coverage:  ['Mock coverage', 'Who has sat each mock exam, and who has not'],
    tests:     ['Tests',     'Test-level statistics and details'],
    attempts:  ['Attempts',  'Per-student test attempt history'],
    warnings:  ['Warnings',  'Proctor violation monitoring'],
    questions: ['Question Bank', 'Question-level accuracy and difficulty analysis'],
};

function navigateTo(sec) {
    if (currentSection === sec) return;
    currentSection = sec;

    // Picking a destination closes the off-canvas sidebar on narrow screens
    document.getElementById('adminSidebar')?.classList.remove('open');

    // Update nav active state
    document.querySelectorAll('.nav-item').forEach(n => {
        n.classList.toggle('active', n.dataset.section === sec);
    });

    // Update page sections
    document.querySelectorAll('.admin-section').forEach(s => {
        s.classList.toggle('active', s.id === `section-${sec}`);
    });

    // Update topbar
    const [title, subtitle] = sectionTitles[sec] || [sec, ''];
    document.getElementById('topbarTitle').textContent = title;
    document.getElementById('topbarSubtitle').textContent = subtitle;

    refreshCurrentSection();
}

function refreshCurrentSection() {
    switch (currentSection) {
        case 'overview':  fetchAndLoadOverview(); break;
        case 'students':  loadStudents(pages.students); break;
        case 'allowlist': loadAllowlist(pages.allowlist); break;
        case 'company':   loadCompanyMocks(); break;
        case 'departments': loadDepartments(); break;
        case 'admins':    loadAdmins(); break;
        case 'demo':      loadDemoExams(); break;
        case 'coverage':  loadCoverage(); break;
        case 'tests':     loadTests(); break;
        case 'attempts':  loadAttempts(pages.attempts); break;
        case 'warnings':  loadWarnings(pages.warnings); break;
        case 'questions': loadQuestions(pages.questions); break;
    }
}

// ── Tests Dropdown (shared across filters) ────────────────────────────────────

async function loadTestsDropdown() {
    try {
        const data = await apiFetch('/tests-list');
        const selectors = [
            '#attemptsTestFilter', '#warningsTestFilter', '#questionsTestFilter'
        ];
        selectors.forEach(sel => {
            const el = document.querySelector(sel);
            if (!el) return;
            el.innerHTML = '<option value="">All Tests</option>';
            data.tests.forEach(t => {
                el.innerHTML += `<option value="${t.id}">${escHtml(t.title)}</option>`;
            });
        });
    } catch (e) { /* silently ignore */ }
}

// ── Overview ──────────────────────────────────────────────────────────────────

async function fetchAndLoadOverview() {
    try {
        const data = await apiFetch('/overview');
        loadOverview(data);
    } catch (e) {
        showToast('Failed to load overview: ' + e.message, 'error');
    }
}

function loadOverview(data) {
    const s = data.stats;
    document.getElementById('statStudents').textContent  = s.total_students;
    document.getElementById('statTests').textContent     = s.total_tests;
    document.getElementById('statAttempts').textContent  = s.total_attempts;
    document.getElementById('statAvgScore').textContent  = fmt(s.avg_score, '0');
    document.getElementById('statMaxScore').textContent  = fmt(s.max_score, '0');
    document.getElementById('statViolations').textContent = s.total_violations;

    // Recent Attempts table
    const tbody = document.getElementById('recentAttemptsBody');
    if (!data.recentAttempts.length) {
        tbody.innerHTML = `<tr><td colspan="4"><div class="empty-state"><h3>No attempts yet</h3></div></td></tr>`;
    } else {
        tbody.innerHTML = data.recentAttempts.map(r => `
            <tr>
                <td>
                    <div class="name-cell">${escHtml(r.student_name)}</div>
                    <div class="sub-text">${escHtml(r.roll_number || '—')}</div>
                </td>
                <td>
                    ${escHtml(r.test_title)}
                    ${r.kind === 'mock' ? '<span class="badge badge-neutral" style="margin-left:6px">Mock</span>' : ''}
                </td>
                <td><strong>${fmtScore(r.score)}</strong></td>
                <td>${fmtDate(r.created_at)}</td>
            </tr>
        `).join('');
    }

    // Charts
    const labels  = data.attemptsPerTest.map(t => t.title);
    const counts  = data.attemptsPerTest.map(t => t.attempt_count);
    const avgs    = data.attemptsPerTest.map(t => parseFloat(t.avg_score) || 0);

    buildBarChart('attemptsChart', labels, counts, 'Attempts', CHART.accent);
    buildBarChart('avgScoreChart', labels, avgs,   'Avg Score', CHART.ink);
}

function buildBarChart(id, labels, data, label, color) {
    const ctx = document.getElementById(id)?.getContext('2d');
    if (!ctx) return;

    if (charts[id]) charts[id].destroy();

    charts[id] = new Chart(ctx, {
        type: 'bar',
        data: {
            labels,
            datasets: [{
                label,
                data,
                backgroundColor: color,
                borderColor: color,
                borderWidth: 0,
                borderRadius: 0,
                borderSkipped: false
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: CHART.ink,
                    borderColor: CHART.ink,
                    borderWidth: 0,
                    titleColor: CHART.surface,
                    bodyColor: CHART.surface,
                    displayColors: false
                }
            },
            scales: {
                x: {
                    ticks: { color: CHART.ink2, font: { size: 11 } },
                    grid: { display: false }
                },
                y: {
                    beginAtZero: true,
                    ticks: { color: CHART.ink2, font: { size: 11 } },
                    grid: { color: CHART.rule }
                }
            }
        }
    });
}

// ── Students ──────────────────────────────────────────────────────────────────

// ── Roster compliance ─────────────────────────────────────────────────────────

// Read once per call so the table, the pagination and the export links can
// never drift apart.
function rosterFilters() {
    const val = id => (document.getElementById(id)?.value || '').trim();
    const f = {
        search: val('fSearch'),
        exam_id: val('fExam'),
        programme: val('fProgramme'),
        discipline: val('fDiscipline'),
        status: val('fStatus'),
        target: val('fTarget'),
        min_attempts: val('fMinAttempts'),
        max_attempts: val('fMaxAttempts'),
        min_pct: val('fMinPct'),
        max_pct: val('fMaxPct'),
        from: val('fFrom'),
        to: val('fTo'),
        sort: val('fSort')
    };
    const params = new URLSearchParams();
    Object.entries(f).forEach(([k, v]) => { if (v !== '') params.append(k, v); });
    return params;
}

function resetRosterFilters() {
    ['fSearch', 'fExam', 'fProgramme', 'fDiscipline', 'fStatus',
     'fMinAttempts', 'fMaxAttempts', 'fMinPct', 'fMaxPct', 'fFrom', 'fTo']
        .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    const t = document.getElementById('fTarget'); if (t) t.value = '3';
    const s = document.getElementById('fSort'); if (s) s.value = 'attempts_asc';
    loadStudents(1);
}

function quickFilter(status) {
    const el = document.getElementById('fStatus');
    if (el) el.value = status;
    loadStudents(1);
}

async function loadFilterOptions() {
    try {
        const data = await apiFetch('/filter-options');
        const fill = (id, rows, label) => {
            const el = document.getElementById(id);
            if (!el || el.options.length > 1) return;
            rows.forEach(r => {
                const value = r.value !== undefined ? r.value : r.id;
                const text = r.value !== undefined
                    ? `${r.value} (${r.count})`
                    : r.title;
                el.innerHTML += `<option value="${escHtml(String(value))}">${escHtml(text)}</option>`;
            });
        };
        fill('fProgramme', data.programmes || []);
        fill('fDiscipline', data.disciplines || []);
        fill('fExam', data.exams || []);

        // The allow-list form offers the existing values as suggestions so new
        // rows keep spelling programmes and disciplines the same way.
        const suggest = (id, rows) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.innerHTML = rows
                .map(r => `<option value="${escHtml(String(r.value))}"></option>`).join('');
        };
        suggest('programmeOptions', data.programmes || []);
        suggest('disciplineOptions', data.disciplines || []);
    } catch (e) { /* dropdowns stay at "All" */ }
}

const ROSTER_LIMIT = 25;

async function loadStudents(page = 1) {
    pages.students = page;
    const params = rosterFilters();
    params.set('page', page);
    params.set('limit', ROSTER_LIMIT);

    const tbody = document.getElementById('studentsTableBody');
    tbody.innerHTML = `<tr><td colspan="11" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;

    try {
        const data = await apiFetch(`/students?${params}`);
        const sum = data.summary || {};

        document.getElementById('rosterTotal').textContent = fmt(sum.roster, '0');
        document.getElementById('rosterNeverIn').textContent = fmt(sum.never_logged_in, '0');
        document.getElementById('rosterNoMocks').textContent = fmt(sum.not_attempted, '0');
        document.getElementById('rosterMetTarget').textContent = fmt(sum.met_target, '0');
        document.getElementById('rosterAvgPct').textContent =
            sum.avg_best_pct === null || sum.avg_best_pct === undefined ? '—' : `${sum.avg_best_pct}%`;

        if (!data.students.length) {
            tbody.innerHTML = `<tr><td colspan="11"><div class="empty-state">
                <h3>No students match</h3><p>Try widening the filters.</p></div></td></tr>`;
        } else {
            tbody.innerHTML = data.students.map(s => {
                // A roster member who has never signed in has no Students row, so
                // the drill-down is keyed by email instead of id.
                const key = s.student_id ? s.student_id : encodeURIComponent(s.email);
                const signedIn = s.student_id
                    ? '<span class="badge badge-neutral">Yes</span>'
                    : '<span class="badge badge-danger">No</span>';
                const mocks = Number(s.attempts) === 0
                    ? '<span class="badge badge-danger">0</span>'
                    : `<strong>${s.attempts}</strong>`;
                return `
                <tr>
                    <td>
                        <div class="name-cell">${escHtml(s.name)}</div>
                        <div class="sub-text">${escHtml(s.email)}</div>
                    </td>
                    <td>${fmt(s.roll_number)}</td>
                    <td>${fmt(s.programme)}</td>
                    <td>${disciplineBadges(s)}</td>
                    <td>${signedIn}</td>
                    <td>${mocks}</td>
                    <td>${fmt(s.exams_attempted, '0')}</td>
                    <td>${s.best_pct === null ? '—' : s.best_pct + '%'}</td>
                    <td>${s.avg_pct === null ? '—' : s.avg_pct + '%'}</td>
                    <td>${s.last_attempt_at ? fmtDate(s.last_attempt_at) : '<span class="muted">Never</span>'}</td>
                    <td>
                        <button type="button" class="btn btn-outline btn-sm"
                            onclick="openStudentDetail('${key}')">View</button>
                    </td>
                </tr>`;
            }).join('');
        }

        renderPagination('studentsPagination', data.total, ROSTER_LIMIT, page, loadStudents);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="11" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Allow list ────────────────────────────────────────────────────────────────

const ALLOW_LIMIT = 25;

// Set while an existing row is being edited; null means the form adds.
let editingAllowId = null;

function allowFormValues() {
    const val = id => (document.getElementById(id)?.value || '').trim();
    return {
        roll_number: val('allowRoll'),
        name: val('allowName'),
        email: val('allowEmail'),
        programme: val('allowProgramme'),
        discipline: val('allowDiscipline'),
        secondary_discipline: val('allowSecondDiscipline')
    };
}

function resetAllowForm() {
    editingAllowId = null;
    ['allowId', 'allowRoll', 'allowName', 'allowEmail', 'allowProgramme', 'allowDiscipline', 'allowSecondDiscipline']
        .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    // A HOD can only add students to their own department; with just one, it
    // is the only valid answer, so fill it in.
    if (access?.role === 'hod' && access.departments.length === 1) {
        document.getElementById('allowDiscipline').value = access.departments[0];
    }
    document.getElementById('allowFormTitle').textContent = 'Add a student';
    document.getElementById('allowSubmitBtn').textContent = 'Add to allow list';
    document.getElementById('allowCancelEdit').style.display = 'none';
}

async function submitAllowForm(e) {
    e.preventDefault();
    const body = allowFormValues();
    const btn = document.getElementById('allowSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const editing = editingAllowId;
        const data = await apiFetch(editing ? `/allowlist/${editing}` : '/allowlist', {
            method: editing ? 'PUT' : 'POST',
            body: JSON.stringify(body)
        });
        showToast(data.message || 'Saved');
        resetAllowForm();
        // A new entry sorts to the top, so go back to page one to show it.
        loadAllowlist(editing ? pages.allowlist : 1);
    } catch (err) {
        showToast(err.message, 'error');
    } finally {
        // A successful save clears editingAllowId, so the label follows the mode
        // the form is left in rather than the one it was submitted in.
        btn.disabled = false;
        btn.textContent = editingAllowId ? 'Save changes' : 'Add to allow list';
    }
}

// Rows carry their own data so editing needs no extra round trip.
let allowRows = [];

function editAllowed(id) {
    const row = allowRows.find(r => r.id === id);
    if (!row) return;
    editingAllowId = id;
    document.getElementById('allowId').value = id;
    document.getElementById('allowRoll').value = row.roll_number || '';
    document.getElementById('allowName').value = row.name || '';
    document.getElementById('allowEmail').value = row.email || '';
    document.getElementById('allowProgramme').value = row.programme || '';
    document.getElementById('allowDiscipline').value = row.discipline || '';
    document.getElementById('allowSecondDiscipline').value = row.secondary_discipline || '';
    document.getElementById('allowFormTitle').textContent = `Editing ${row.name}`;
    document.getElementById('allowSubmitBtn').textContent = 'Save changes';
    document.getElementById('allowCancelEdit').style.display = 'inline-flex';
    document.getElementById('allowForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function toggleAllowed(id, makeActive) {
    try {
        await apiFetch(`/allowlist/${id}`, {
            method: 'PUT',
            body: JSON.stringify({ is_active: makeActive })
        });
        showToast(makeActive ? 'Access restored' : 'Access blocked');
        loadAllowlist(pages.allowlist);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function removeAllowed(id) {
    const row = allowRows.find(r => r.id === id);
    const who = row ? `${row.name} (${row.email})` : 'this entry';
    if (!confirm(`Remove ${who} from the allow list?\n\nThey will no longer be able to sign in. Past attempts and results are kept.`)) return;
    try {
        const data = await apiFetch(`/allowlist/${id}`, { method: 'DELETE' });
        showToast(data.message || 'Removed');
        loadAllowlist(pages.allowlist);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function loadAllowlist(page = 1) {
    pages.allowlist = page;
    const val = id => (document.getElementById(id)?.value || '').trim();
    const params = new URLSearchParams({ page, limit: ALLOW_LIMIT });
    if (val('allowSearch')) params.append('search', val('allowSearch'));
    if (val('allowStatus')) params.append('status', val('allowStatus'));

    const tbody = document.getElementById('allowTableBody');
    tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;

    try {
        const data = await apiFetch(`/allowlist?${params}`);
        const sum = data.summary || {};
        document.getElementById('allowTotal').textContent = fmt(sum.total, '0');
        document.getElementById('allowActive').textContent = fmt(sum.active, '0');
        document.getElementById('allowInactive').textContent = fmt(sum.inactive, '0');
        document.getElementById('allowSignedIn').textContent = fmt(sum.signed_in, '0');

        allowRows = data.students || [];

        if (!allowRows.length) {
            tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state">
                <h3>Nobody on the allow list</h3>
                <p>Add a student with the form above.</p></div></td></tr>`;
        } else {
            tbody.innerHTML = allowRows.map(r => {
                const active = Number(r.is_active) === 1;
                return `
                <tr>
                    <td>
                        <div class="name-cell">${escHtml(r.name)}</div>
                        <div class="sub-text">${escHtml(r.email)}</div>
                    </td>
                    <td>${fmt(r.roll_number)}</td>
                    <td>${fmt(r.programme)}</td>
                    <td>${disciplineBadges(r)}</td>
                    <td>${active
                        ? '<span class="badge badge-neutral">Active</span>'
                        : '<span class="badge badge-danger">Blocked</span>'}</td>
                    <td>${Number(r.has_account)
                        ? '<span class="badge badge-neutral">Yes</span>'
                        : '<span class="muted">Not yet</span>'}</td>
                    <td>${fmtDate(r.created_at)}</td>
                    <td>
                        <div class="row-actions">
                            <button type="button" class="btn btn-outline btn-sm"
                                onclick="editAllowed(${r.id})">Edit</button>
                            <button type="button" class="btn btn-outline btn-sm"
                                onclick="toggleAllowed(${r.id}, ${!active})">${active ? 'Block' : 'Unblock'}</button>
                            <button type="button" class="btn btn-danger btn-sm"
                                onclick="removeAllowed(${r.id})">Remove</button>
                        </div>
                    </td>
                </tr>`;
            }).join('');
        }

        renderPagination('allowPagination', data.total, ALLOW_LIMIT, page, loadAllowlist);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Departments & HODs (admin only) ───────────────────────────────────────────

// Rows carry their own data so Edit / Assign need no extra round trip.
let deptRows = [];
let hodRows = [];
// Set while an existing HOD is being edited; null means the form assigns.
let editingHodId = null;

function resetHodForm() {
    editingHodId = null;
    ['hodDepartment', 'hodName', 'hodEmail']
        .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    document.getElementById('hodFormTitle').textContent = 'Assign a head of department';
    document.getElementById('hodSubmitBtn').textContent = 'Assign HOD';
    document.getElementById('hodCancelEdit').style.display = 'none';
}

// Keeps whatever was picked when the list reloads after a save.
function fillHodDepartments() {
    const el = document.getElementById('hodDepartment');
    const current = el.value;
    el.innerHTML = '<option value="">Choose a department</option>' + deptRows
        .map(d => `<option value="${escHtml(d.department)}">${escHtml(d.department)}</option>`).join('');
    el.value = current;
}

function assignHodTo(index) {
    const dept = deptRows[index];
    if (!dept) return;
    resetHodForm();
    document.getElementById('hodDepartment').value = dept.department;
    document.getElementById('hodForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.getElementById('hodName').focus({ preventScroll: true });
}

function editHod(id) {
    const hod = hodRows.find(h => h.id === id);
    if (!hod) return;
    editingHodId = id;
    document.getElementById('hodDepartment').value = hod.department;
    document.getElementById('hodName').value = hod.name || '';
    document.getElementById('hodEmail').value = hod.email || '';
    document.getElementById('hodFormTitle').textContent = `Editing ${hod.name}`;
    document.getElementById('hodSubmitBtn').textContent = 'Save changes';
    document.getElementById('hodCancelEdit').style.display = 'inline-flex';
    document.getElementById('hodForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function submitHodForm(e) {
    e.preventDefault();
    const val = id => (document.getElementById(id)?.value || '').trim();
    const body = { department: val('hodDepartment'), name: val('hodName'), email: val('hodEmail') };
    const btn = document.getElementById('hodSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const editing = editingHodId;
        const data = await apiFetch(editing ? `/hods/${editing}` : '/hods', {
            method: editing ? 'PUT' : 'POST',
            body: JSON.stringify(body)
        });
        showToast(data.message || 'Saved');
        resetHodForm();
        loadDepartments();
    } catch (err) {
        showToast(err.message, 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = editingHodId ? 'Save changes' : 'Assign HOD';
    }
}

async function toggleHod(id, makeActive) {
    try {
        await apiFetch(`/hods/${id}`, {
            method: 'PUT',
            body: JSON.stringify({ is_active: makeActive })
        });
        showToast(makeActive ? 'HOD access restored' : 'HOD access suspended');
        loadDepartments();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function removeHod(id) {
    const hod = hodRows.find(h => h.id === id);
    const who = hod ? `${hod.name} (${hod.email}) as head of ${hod.department}` : 'this HOD';
    if (!confirm(`Remove ${who}?\n\nThey will lose console access for this department straight away.`)) return;
    try {
        const data = await apiFetch(`/hods/${id}`, { method: 'DELETE' });
        showToast(data.message || 'Removed');
        loadDepartments();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function loadDepartments() {
    const tbody = document.getElementById('deptTableBody');
    tbody.innerHTML = `<tr><td colspan="4" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;

    try {
        const data = await apiFetch('/departments');
        deptRows = data.departments || [];
        hodRows = deptRows.flatMap(d => d.heads);

        const isActive = h => Number(h.is_active) === 1;
        document.getElementById('deptTotal').textContent = deptRows.length;
        document.getElementById('deptNoHod').textContent =
            deptRows.filter(d => !d.heads.some(isActive)).length;
        // People, not assignments: one HOD heading two departments counts once.
        document.getElementById('deptHodCount').textContent =
            new Set(hodRows.map(h => h.email)).size;

        fillHodDepartments();

        if (!deptRows.length) {
            tbody.innerHTML = `<tr><td colspan="4"><div class="empty-state">
                <h3>No departments yet</h3>
                <p>Departments come from the Discipline column of the allow list. Add students first.</p>
                </div></td></tr>`;
            return;
        }

        tbody.innerHTML = deptRows.map((d, i) => {
            const heads = d.heads.length
                ? `<div class="hod-list">${d.heads.map(h => `
                    <div class="hod-entry${isActive(h) ? '' : ' is-inactive'}">
                        <div>
                            <div class="name-cell">${escHtml(h.name)}
                                ${isActive(h) ? '' : '<span class="badge badge-danger">Suspended</span>'}</div>
                            <div class="sub-text">${escHtml(h.email)} ·
                                ${h.last_login_at ? `last signed in ${fmtDate(h.last_login_at)}` : 'never signed in'}</div>
                        </div>
                        <div class="row-actions">
                            <button type="button" class="btn btn-outline btn-sm"
                                onclick="editHod(${h.id})">Edit</button>
                            <button type="button" class="btn btn-outline btn-sm"
                                onclick="toggleHod(${h.id}, ${!isActive(h)})">${isActive(h) ? 'Suspend' : 'Restore'}</button>
                            <button type="button" class="btn btn-danger btn-sm"
                                onclick="removeHod(${h.id})">Remove</button>
                        </div>
                    </div>`).join('')}</div>`
                : '<span class="badge badge-danger">No HOD assigned</span>';
            return `
            <tr>
                <td><div class="name-cell">${escHtml(d.department)}</div></td>
                <td>${d.students}<div class="sub-text">${d.active_students} active</div></td>
                <td>${heads}</td>
                <td>
                    <button type="button" class="btn btn-outline btn-sm"
                        onclick="assignHodTo(${i})">Assign HOD</button>
                </td>
            </tr>`;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="4" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Admins (admin only) ───────────────────────────────────────────────────────

// Console-added admins (editable) and the ADMIN_EMAILS from .env (read-only).
let adminRows = [];
let editingAdminId = null;

function resetAdminForm() {
    editingAdminId = null;
    ['adminFormName', 'adminFormEmail']
        .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    document.getElementById('adminFormEmail').disabled = false;
    document.getElementById('adminFormTitle').textContent = 'Add an admin';
    document.getElementById('adminSubmitBtn').textContent = 'Add admin';
    document.getElementById('adminCancelEdit').style.display = 'none';
}

function editAdmin(id) {
    const row = adminRows.find(a => a.id === id);
    if (!row) return;
    editingAdminId = id;
    document.getElementById('adminFormName').value = row.name || '';
    const email = document.getElementById('adminFormEmail');
    email.value = row.email || '';
    // The server refuses moving your own access to another address.
    email.disabled = Boolean(row.is_me);
    document.getElementById('adminFormTitle').textContent = `Editing ${row.name}`;
    document.getElementById('adminSubmitBtn').textContent = 'Save changes';
    document.getElementById('adminCancelEdit').style.display = 'inline-flex';
    document.getElementById('adminForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function submitAdminForm(e) {
    e.preventDefault();
    const val = id => (document.getElementById(id)?.value || '').trim();
    const body = { name: val('adminFormName'), email: val('adminFormEmail') };
    const btn = document.getElementById('adminSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const editing = editingAdminId;
        const data = await apiFetch(editing ? `/admins/${editing}` : '/admins', {
            method: editing ? 'PUT' : 'POST',
            body: JSON.stringify(body)
        });
        showToast(data.message || 'Saved');
        resetAdminForm();
        loadAdmins();
    } catch (err) {
        showToast(err.message, 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = editingAdminId ? 'Save changes' : 'Add admin';
    }
}

async function toggleAdmin(id, makeActive) {
    const row = adminRows.find(a => a.id === id);
    if (!makeActive && !confirm(`Suspend ${row ? `${row.name} (${row.email})` : 'this admin'}?\n\nThey will lose console access straight away.`)) return;
    try {
        await apiFetch(`/admins/${id}`, {
            method: 'PUT',
            body: JSON.stringify({ is_active: makeActive })
        });
        showToast(makeActive ? 'Admin access restored' : 'Admin access suspended');
        loadAdmins();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function removeAdmin(id) {
    const row = adminRows.find(a => a.id === id);
    const who = row ? `${row.name} (${row.email})` : 'this admin';
    if (!confirm(`Remove ${who} from the admins?\n\nThey will lose console access straight away.`)) return;
    try {
        const data = await apiFetch(`/admins/${id}`, { method: 'DELETE' });
        showToast(data.message || 'Removed');
        loadAdmins();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function loadAdmins() {
    const tbody = document.getElementById('adminTableBody');
    tbody.innerHTML = `<tr><td colspan="4" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;

    try {
        const data = await apiFetch('/admins');
        const me = data.me || '';
        const config = data.config || [];
        adminRows = (data.admins || []).map(a => ({ ...a, is_me: String(a.email).toLowerCase() === me }));

        const isActive = a => Number(a.is_active) === 1;
        document.getElementById('adminActiveCount').textContent =
            config.length + adminRows.filter(isActive).length;
        document.getElementById('adminDbCount').textContent = adminRows.length;
        document.getElementById('adminEnvCount').textContent = config.length;

        const youBadge = ' <span class="badge badge-info">You</span>';

        const configRows = config.map(email => `
            <tr>
                <td><div class="name-cell">${escHtml(email)}${email === me ? youBadge : ''}</div></td>
                <td><span class="badge badge-neutral">Server config</span>
                    <div class="sub-text">ADMIN_EMAILS in .env</div></td>
                <td><span class="badge badge-success">Active</span></td>
                <td><span class="sub-text">Change on the server</span></td>
            </tr>`);

        const dbRows = adminRows.map(a => `
            <tr>
                <td>
                    <div class="name-cell">${escHtml(a.name)}${a.is_me ? youBadge : ''}</div>
                    <div class="sub-text">${escHtml(a.email)} ·
                        ${a.last_login_at ? `last opened the console ${fmtDate(a.last_login_at)}` : 'never opened the console'}</div>
                </td>
                <td><span class="badge badge-accent">Console</span>
                    <div class="sub-text">${a.added_by ? `added by ${escHtml(a.added_by)}` : ''}
                        ${a.created_at ? `on ${fmtDate(a.created_at)}` : ''}</div></td>
                <td>${isActive(a)
                    ? '<span class="badge badge-success">Active</span>'
                    : '<span class="badge badge-danger">Suspended</span>'}</td>
                <td>
                    <div class="row-actions">
                        <button type="button" class="btn btn-outline btn-sm"
                            onclick="editAdmin(${a.id})">Edit</button>
                        ${a.is_me ? '' : `
                        <button type="button" class="btn btn-outline btn-sm"
                            onclick="toggleAdmin(${a.id}, ${!isActive(a)})">${isActive(a) ? 'Suspend' : 'Restore'}</button>
                        <button type="button" class="btn btn-danger btn-sm"
                            onclick="removeAdmin(${a.id})">Remove</button>`}
                    </div>
                </td>
            </tr>`);

        const rows = [...configRows, ...dbRows];
        tbody.innerHTML = rows.length ? rows.join('') : `<tr><td colspan="4"><div class="empty-state">
            <h3>No admins yet</h3><p>Add one with the form above.</p></div></td></tr>`;
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="4" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Try a test (admin only) ──────────────────────────────────────────────────

const PAGE_BASE = subpathMatch ? subpathMatch[1] : '';

async function loadDemoExams() {
    const tbody = document.getElementById('demoTableBody');
    tbody.innerHTML = `<tr><td colspan="5" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;
    try {
        const { exams } = await apiFetch('/demo/exams');
        if (!exams.length) {
            tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state"><h3>No tests yet</h3></div></td></tr>`;
            return;
        }
        tbody.innerHTML = exams.map(e => {
            // A company mock that gives each student their own department's
            // paper needs one picked; any other test has just one paper.
            let paper = '—';
            if (e.papers.length > 1) {
                paper = `<select class="filter-select" id="demoPaper-${e.id}" aria-label="Paper for ${escHtml(e.title)}">
                    ${e.papers.map(k => `<option value="${escHtml(k)}">${escHtml(k)}</option>`).join('')}
                </select>`;
            } else if (e.papers.length === 1) {
                paper = escHtml(e.papers[0]);
            }
            return `
            <tr>
                <td>
                    <div class="name-cell">${escHtml(e.title)}</div>
                    <div class="sub-text">${e.kind === 'company' ? 'Company mock' : 'Department mock'}${e.is_active ? '' : ' · Inactive'}</div>
                </td>
                <td>${e.total_questions}</td>
                <td>${e.duration_minutes} min</td>
                <td>${paper}</td>
                <td>
                    <button type="button" class="btn btn-primary btn-sm"
                        onclick="tryTest(${e.id}, this)">Try</button>
                </td>
            </tr>`;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="5" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

async function tryTest(examId, btn) {
    const paperKey = document.getElementById(`demoPaper-${examId}`)?.value;
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
        const data = await apiFetch('/demo/start', {
            method: 'POST',
            body: JSON.stringify({ exam_id: examId, paper_key: paperKey })
        });
        if (data.session_token) {
            token = data.session_token;
            localStorage.setItem('token', token);
        }
        // Fullscreen must follow the click, as on the student dashboard. If the
        // browser refuses, the exam page asks for it instead.
        try {
            const el = document.documentElement;
            if (el.requestFullscreen) await el.requestFullscreen();
            else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
        } catch { /* the exam page prompts */ }
        window.location.href = `${PAGE_BASE}/exam-arena.html?demo=${encodeURIComponent(data.attemptId)}`;
    } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
        btn.textContent = 'Try';
    }
}

// ── Coverage by exam ──────────────────────────────────────────────────────────

async function loadCoverage() {
    const tbody = document.getElementById('coverageTableBody');
    tbody.innerHTML = `<tr><td colspan="9" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;
    try {
        const data = await apiFetch('/exam-coverage');
        if (!data.exams.length) {
            tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state">
                <h3>No published mock exams</h3></div></td></tr>`;
            return;
        }
        tbody.innerHTML = data.exams.map(e => {
            const eligible = Number(e.eligible) || 0;
            const done = Number(e.students_attempted) || 0;
            const pct = eligible ? Math.round((done / eligible) * 1000) / 10 : 0;
            return `
            <tr>
                <td>
                    <div class="name-cell">${escHtml(e.title)}</div>
                    <div class="sub-text">${escHtml(e.code || '')} · ${e.total_questions} Q · ${e.duration_minutes} min</div>
                </td>
                <td>${eligible}</td>
                <td>${done}</td>
                <td>${Math.max(0, eligible - done)}</td>
                <td>
                    <div class="coverage-meter${done === 0 ? ' is-zero' : ''}">
                        <div class="meter-track"><div class="meter-fill" style="width:${pct}%"></div></div>
                        <span class="meter-value">${pct}%</span>
                    </div>
                </td>
                <td>${e.attempts}</td>
                <td>${e.avg_pct === null ? '—' : e.avg_pct + '%'}</td>
                <td>${e.last_attempt_at ? fmtDate(e.last_attempt_at) : '<span class="muted">Never</span>'}</td>
                <td>
                    <button type="button" class="btn btn-outline btn-sm"
                        onclick="drillIntoExam(${e.id})">Who is missing</button>
                </td>
            </tr>`;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="9" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// Jump from a coverage row straight to the students who have not sat that exam.
function drillIntoExam(examId) {
    // Set the filters before navigating: navigateTo() refreshes the section it
    // lands on, so doing it the other way round fires a throwaway query first.
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set('fExam', String(examId));
    set('fStatus', 'not_attempted');
    pages.students = 1;

    if (currentSection === 'students') loadStudents(1);
    else navigateTo('students');
}

async function openStudentDetail(studentKey) {
    const panel = document.getElementById('studentDetail');
    const content = document.getElementById('studentDetailContent');
    panel.classList.add('open');
    content.innerHTML = '<div class="loading-spinner"><div class="spinner"></div><p>Loading…</p></div>';
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    try {
        const data = await apiFetch(`/students/${studentKey}`);
        const s = data.student;
        document.getElementById('studentDetailTitle').textContent = s.name;

        const totalAttempts = data.examStats.reduce((n, e) => n + Number(e.attempts), 0);
        const examsSat = data.examStats.filter(e => Number(e.attempts) > 0).length;

        content.innerHTML = `
            <div class="detail-meta-grid">
                <div class="detail-meta-item"><div class="meta-label">Email</div><div class="meta-value" style="font-size:13px">${escHtml(s.email)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Roll No</div><div class="meta-value">${fmt(s.roll_number)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Programme</div><div class="meta-value" style="font-size:14px">${fmt(s.programme)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Discipline</div><div class="meta-value" style="font-size:14px">${escHtml(fmt(s.discipline))}${s.secondary_discipline ? ` + ${escHtml(s.secondary_discipline)}` : ''}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Signed In</div><div class="meta-value" style="font-size:14px">${s.has_signed_in ? fmtDate(s.registered_at) : 'Never'}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Mocks Taken</div><div class="meta-value">${totalAttempts}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Exams Sat</div><div class="meta-value">${examsSat} / ${data.examStats.length}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Violations</div><div class="meta-value">${data.violations.length}</div></div>
            </div>

            <h4 class="detail-subhead">Performance on each mock exam</h4>
            <div class="admin-table-wrap">
                <table class="admin-table">
                    <thead><tr>
                        <th>Mock exam</th><th>Attempts</th><th>Best</th><th>Best %</th>
                        <th>Avg</th><th>Last attempt</th>
                    </tr></thead>
                    <tbody>
                        ${data.examStats.map(e => Number(e.attempts) === 0 ? `
                            <tr class="exam-stat-row-none">
                                <td>${escHtml(e.title)}</td>
                                <td><span class="badge badge-danger">Not attempted</span></td>
                                <td>—</td><td>—</td><td>—</td><td>—</td>
                            </tr>` : `
                            <tr>
                                <td>${escHtml(e.title)}</td>
                                <td><strong>${e.attempts}</strong></td>
                                <td>${fmtScore(e.best_score)} / ${fmtScore(e.max_score)}</td>
                                <td>${e.best_pct === null ? '—' : e.best_pct + '%'}</td>
                                <td>${fmtScore(e.avg_score)}</td>
                                <td>${fmtDate(e.last_attempt_at)}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>
            </div>

            <h4 class="detail-subhead">Every attempt</h4>
            ${data.attempts.length ? `
            <div class="admin-table-wrap">
                <table class="admin-table">
                    <thead><tr>
                        <th>Exam</th><th>Score</th><th>Correct</th><th>Wrong</th>
                        <th>Time</th><th>Flags</th><th>Submitted</th>
                    </tr></thead>
                    <tbody>
                        ${data.attempts.map(a => `
                            <tr>
                                <td>${escHtml(a.title)}${a.kind === 'legacy' ? ' <span class="badge badge-neutral">Legacy</span>' : ''}</td>
                                <td><strong>${fmtScore(a.score)}</strong> / ${fmtScore(a.max_score)}</td>
                                <td>${fmt(a.total_correct)}</td>
                                <td>${fmt(a.total_wrong)}</td>
                                <td>${fmtTime(a.time_taken_seconds)}</td>
                                <td>${Number(a.auto_submitted) ? '<span class="badge badge-danger">Auto</span>' :
                                     (Number(a.violation_count) ? `<span class="badge badge-warning">${a.violation_count}</span>` : '—')}</td>
                                <td>${fmtDate(a.created_at)}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>
            </div>` : '<p class="muted" style="font-size:13px">No attempts recorded.</p>'}

            ${data.violations.length ? `
            <h4 class="detail-subhead">Violations</h4>
            <div class="admin-table-wrap">
                <table class="admin-table">
                    <thead><tr><th>Exam</th><th>Type</th><th>Count</th><th>Auto-Submitted</th><th>Date</th></tr></thead>
                    <tbody>
                        ${data.violations.map(v => `
                            <tr>
                                <td>${escHtml(v.test_title)}</td>
                                <td><span class="badge badge-warning">${escHtml(v.violation_type)}</span></td>
                                <td>${v.violation_count}</td>
                                <td>${v.auto_submitted ? '<span class="badge badge-danger">Yes</span>' : '<span class="badge badge-neutral">No</span>'}</td>
                                <td>${fmtDate(v.created_at)}</td>
                            </tr>`).join('')}
                    </tbody>
                </table>
            </div>` : ''}
        `;
    } catch (e) {
        content.innerHTML = `<p class="notice notice-alert">Error loading student: ${escHtml(e.message)}</p>`;
    }
}

function closeStudentDetail() {
    document.getElementById('studentDetail').classList.remove('open');
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function loadTests() {
    const tbody = document.getElementById('testsTableBody');
    tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner"><div class="spinner"></div></td></tr>`;

    try {
        const data = await apiFetch('/tests');
        if (!data.tests.length) {
            tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><h3>No tests found</h3></div></td></tr>`;
        } else {
            tbody.innerHTML = data.tests.map(t => `
                <tr>
                    <td>
                        <div class="name-cell">${escHtml(t.title)}</div>
                        ${t.kind === 'mock' ? `<div class="sub-text">Mock exam · ${t.total_questions} drawn per attempt</div>` : ''}
                    </td>
                    <td>${t.duration_minutes} min</td>
                    <td title="${t.kind === 'mock' ? 'Questions in the bank this exam draws from' : 'Questions in this fixed paper'}">${t.question_count}</td>
                    <td>${t.attempt_count}</td>
                    <td>${t.unique_students}</td>
                    <td>${fmtScore(t.avg_score)}</td>
                    <td>${fmtScore(t.max_score)} / ${fmtScore(t.min_score)}</td>
                    <td>${fmtDate(t.created_at)}</td>
                </tr>
            `).join('');
        }
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Attempts ──────────────────────────────────────────────────────────────────

async function loadAttempts(page = 1) {
    pages.attempts = page;
    const test_id = document.getElementById('attemptsTestFilter').value;
    const params = new URLSearchParams({ page, limit: 20 });
    if (test_id) params.append('test_id', test_id);

    const tbody = document.getElementById('attemptsTableBody');
    tbody.innerHTML = `<tr><td colspan="9" class="loading-spinner"><div class="spinner"></div></td></tr>`;

    try {
        const data = await apiFetch(`/attempts?${params}`);

        if (!data.attempts.length) {
            tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state"><h3>No attempts found</h3></div></td></tr>`;
        } else {
            tbody.innerHTML = data.attempts.map(a => `
                <tr>
                    <td>
                        <div class="name-cell">${escHtml(a.student_name)}</div>
                        <div class="sub-text">${escHtml(a.roll_number || '—')}</div>
                    </td>
                    <td>${fmt(a.roll_number)}</td>
                    <td>${a.branch ? `<span class="badge badge-neutral">${escHtml(a.branch)}</span>` : '—'}</td>
                    <td>
                        ${escHtml(a.test_title)}
                        ${a.kind === 'mock' ? '<span class="badge badge-neutral" style="margin-left:6px">Mock</span>' : ''}
                    </td>
                    <td><strong>${fmtScore(a.score)}</strong> / ${fmtScore(a.max_score)}</td>
                    <td>${fmtTime(a.time_taken_seconds)}</td>
                    <td>${a.has_violation ? '<span class="badge badge-danger">Yes</span>' : '<span class="badge badge-neutral">—</span>'}</td>
                    <td>${fmtDate(a.created_at)}</td>
                    <td>
                        <button type="button" class="btn btn-outline btn-sm" title="View attempt detail"
                            onclick="openAttemptDetail(${a.id}, '${a.kind || 'legacy'}')">View</button>
                    </td>
                </tr>
            `).join('');
        }

        renderPagination('attemptsPagination', data.total, 20, page, loadAttempts);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="9" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

async function openAttemptDetail(resultId, kind = 'legacy') {
    const panel = document.getElementById('attemptDetail');
    const content = document.getElementById('attemptDetailContent');
    panel.classList.add('open');
    content.innerHTML = '<div class="loading-spinner"><div class="spinner"></div><p>Loading question-level responses…</p></div>';
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    try {
        const data = await apiFetch(`/attempts/${resultId}?kind=${encodeURIComponent(kind)}`);
        const r = data.result;
        attemptQuestions = data.questions;
        attemptKind = kind;

        const correctCount = data.questions.filter(q => q.is_correct === true).length;
        const wrongCount   = data.questions.filter(q => q.is_correct === false).length;
        const skippedCount = data.questions.filter(q => q.is_skipped).length;

        content.innerHTML = `
            <div class="detail-meta-grid">
                <div class="detail-meta-item"><div class="meta-label">Student</div><div class="meta-value" style="font-size:15px">${escHtml(r.student_name)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Roll No</div><div class="meta-value">${fmt(r.roll_number)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Test</div><div class="meta-value" style="font-size:13px">${escHtml(r.test_title)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Score</div><div class="meta-value">${r.score}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Correct</div><div class="meta-value">${correctCount}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Wrong</div><div class="meta-value">${wrongCount}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Skipped</div><div class="meta-value">${skippedCount}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Time Taken</div><div class="meta-value">${fmtTime(r.time_taken_seconds)}</div></div>
                <div class="detail-meta-item"><div class="meta-label">Submitted</div><div class="meta-value" style="font-size:12px">${fmtDate(r.created_at)}</div></div>
            </div>

            <h4 class="detail-subhead">Question Responses</h4>
            ${data.questions.map((q, i) => {
                const cls = q.is_skipped ? 'skipped' : (q.is_correct ? 'correct' : 'wrong');
                let optLabel = q.student_answer || 'Not Answered';
                if (q.options && q.student_answer) {
                    try {
                        const opts = typeof q.options === 'string' ? JSON.parse(q.options) : q.options;
                        if (typeof opts === 'object' && opts[q.student_answer]) {
                            optLabel = `${q.student_answer}: ${opts[q.student_answer]}`;
                        }
                    } catch(e) {}
                }
                return `
                    <div class="q-answer-row ${cls}">
                        <div class="q-status-dot"></div>
                        <div class="q-text">
                            <strong>Q${i+1}. ${escHtml(truncate(q.question_text, 120))}</strong>
                            <div style="margin-top:4px">
                                Answered <span class="given">${escHtml(optLabel)}</span>
                                ${!q.is_skipped && !q.is_correct ? ` · correct: <strong>${escHtml(q.correct_answer)}</strong>` : ''}
                            </div>
                            <button type="button" class="q-detail-link"
                                onclick="openAttemptQuestion(${i})">View question</button>
                        </div>
                        <div class="q-answer-meta">
                            <span>${escHtml(q.section_name || '—')}</span>
                            <span>${fmtMarks(q.marks_awarded)}</span>
                        </div>
                    </div>`;
            }).join('')}
        `;
    } catch (e) {
        content.innerHTML = `<p class="notice notice-alert">Error loading attempt: ${escHtml(e.message)}</p>`;
    }
}

function closeAttemptDetail() {
    document.getElementById('attemptDetail').classList.remove('open');
}

// ── Warnings ──────────────────────────────────────────────────────────────────

async function loadWarnings(page = 1) {
    pages.warnings = page;
    const test_id     = document.getElementById('warningsTestFilter').value;
    const auto_sub    = document.getElementById('warningsAutoFilter').value;
    const params = new URLSearchParams({ page, limit: 20 });
    if (test_id)   params.append('test_id', test_id);
    if (auto_sub)  params.append('auto_submitted', auto_sub);

    const tbody = document.getElementById('warningsTableBody');
    tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner"><div class="spinner"></div></td></tr>`;

    try {
        const data = await apiFetch(`/warnings?${params}`);

        // Update summary stat cards
        document.getElementById('warnTotalViolations').textContent = data.summary.total_violations;
        document.getElementById('warnAutoSubmitted').textContent   = data.summary.auto_submitted_count;
        document.getElementById('warnFiltered').textContent        = data.total;

        if (!data.violations.length) {
            tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><h3>No violations found</h3><p>No proctoring events match the current filters.</p></div></td></tr>`;
        } else {
            tbody.innerHTML = data.violations.map(v => `
                <tr>
                    <td>
                        <div class="name-cell">${escHtml(v.student_name)}</div>
                        <div class="sub-text">${escHtml(v.email)}</div>
                    </td>
                    <td>${fmt(v.roll_number)}</td>
                    <td>${v.branch ? `<span class="badge badge-neutral">${escHtml(v.branch)}</span>` : '—'}</td>
                    <td>${escHtml(v.test_title)}</td>
                    <td><span class="badge badge-warning">${escHtml(v.violation_type)}</span></td>
                    <td><strong>${v.violation_count}</strong></td>
                    <td>${v.auto_submitted ? '<span class="badge badge-danger">Auto-Submitted</span>' : '<span class="badge badge-neutral">Manual</span>'}</td>
                    <td>${fmtDate(v.created_at)}</td>
                </tr>
            `).join('');
        }

        renderPagination('warningsPagination', data.total, 20, page, loadWarnings);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="8" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// ── Questions ─────────────────────────────────────────────────────────────────

async function loadQuestions(page = 1) {
    pages.questions = page;
    const test_id = document.getElementById('questionsTestFilter').value;
    const params = new URLSearchParams({ page, limit: 30 });
    if (test_id) params.append('test_id', test_id);

    const tbody = document.getElementById('questionsTableBody');
    tbody.innerHTML = `<tr><td colspan="10" class="loading-spinner"><div class="spinner"></div></td></tr>`;

    try {
        const data = await apiFetch(`/questions?${params}`);

        if (!data.questions.length) {
            tbody.innerHTML = `<tr><td colspan="10"><div class="empty-state"><h3>No questions found</h3></div></td></tr>`;
        } else {
            tbody.innerHTML = data.questions.map((q, i) => {
                const diffClass = {
                    easy: 'diff-easy', medium: 'diff-medium',
                    hard: 'diff-hard', unattempted: 'diff-na'
                }[q.difficulty] || 'diff-na';

                return `
                    <tr class="row-clickable" tabindex="0" data-qid="${escHtml(q.id)}"
                        title="View question detail"
                        onclick="openQuestionDetail(this.dataset.qid)"
                        onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openQuestionDetail(this.dataset.qid); }">
                        <td class="muted">${((page - 1) * 30) + i + 1}</td>
                        <td style="max-width:280px">
                            <span title="${escHtml(q.question_text)}">${escHtml(truncate(q.question_text, 90))}</span>
                        </td>
                        <td>${escHtml(q.test_title)}</td>
                        <td>${fmt(q.section_name)}</td>
                        <td><span class="badge badge-accent">${q.question_type}</span></td>
                        <td>+${q.marks}</td>
                        <td>${q.attempt_count}</td>
                        <td>${q.correct_count}</td>
                        <td>${q.accuracy_pct !== null ? q.accuracy_pct + '%' : '—'}</td>
                        <td><span class="${diffClass}">${q.difficulty.charAt(0).toUpperCase() + q.difficulty.slice(1)}</span></td>
                    </tr>
                `;
            }).join('');
        }

        renderPagination('questionsPagination', data.total, 30, page, loadQuestions);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="10" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

// Root-relative asset paths ("/questions/...") need the /mock subpath prefix when
// the portal is served under one; Drive share links need their direct form.
function assetUrl(url) {
    if (!url) return '';
    const drive = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]+)/);
    if (drive) return `https://drive.google.com/uc?export=view&id=${drive[1]}`;
    return url.startsWith('/') && subpathMatch ? `${subpathMatch[1]}${url}` : url;
}

function isImageValue(v) {
    return typeof v === 'string'
        && (/^(https?:\/\/|\/).*\.(png|jpe?g|gif|webp|svg)$/i.test(v) || /drive\.google\.com/.test(v));
}

const QUESTION_TYPE_LABELS = { MCQ: 'Multiple choice', MSQ: 'Multiple select', NAT: 'Numerical answer' };

// ── One question of one attempt ───────────────────────────────────────────────
// Opened from an attempt's responses: the question, its options, the correct
// one, what this student picked and the marks they got. (The Questions page
// opens openQuestionDetail instead, which shows how everyone did.)

let attemptQuestions = [];
let attemptKind = 'legacy';

function fmtMarks(n) {
    const v = Number(n) || 0;
    if (v > 0) return `+${v}`;
    if (v < 0) return `−${Math.abs(v)}`;
    return '0';
}

function openAttemptQuestion(index) {
    const q = attemptQuestions[index];
    if (!q) return;
    const panel = document.getElementById('questionDetail');
    const content = document.getElementById('questionDetailContent');
    panel.dataset.loading = '';
    document.getElementById('questionDetailTitle').textContent =
        `Q${index + 1}${q.section_name ? ` · ${q.section_name}` : ''}`;

    const isNat = q.question_type === 'NAT';
    const given = q.student_answer === null || q.student_answer === undefined || q.student_answer === ''
        ? null : String(q.student_answer);

    let correct = String(q.correct_answer ?? '—');
    if (isNat && q.answer_min !== null && q.answer_min !== undefined
        && q.answer_max !== null && q.answer_max !== undefined && q.answer_min !== q.answer_max) {
        correct = `${q.answer_min} to ${q.answer_max}`;
    }

    // Question: mock-bank questions are an image only (their question_text is
    // just the file name); legacy questions have text and maybe an image.
    let body = '';
    if (attemptKind !== 'mock' && q.question_text) {
        body += `<div class="q-detail-text">${escHtml(q.question_text)}</div>`;
    }
    if (q.image_url) {
        body += `<img class="q-detail-image" src="${escHtml(assetUrl(q.image_url))}" alt="Question ${index + 1}"
            style="margin-top:${body ? '10px' : '0'}">`;
    }
    if (!body) body = '<p class="sub-text">No question stored.</p>';

    let options = '';
    if (!isNat) {
        let opts = q.options;
        if (typeof opts === 'string') { try { opts = JSON.parse(opts); } catch { opts = null; } }
        let entries = opts && typeof opts === 'object' ? Object.entries(opts) : [];
        // Bank questions print their options inside the image.
        if (!entries.length) entries = ['A', 'B', 'C', 'D'].map(k => [k, null]);

        const keys = String(q.correct_answer || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
        const isKey = k => keys.includes(String(k).toUpperCase());
        const isGiven = k => given !== null && String(k).toUpperCase() === given.toUpperCase();

        options = `
            <h4 class="detail-subhead">Options</h4>
            ${entries.map(([key, value]) => {
                const cls = isKey(key) ? 'correct' : (isGiven(key) ? 'wrong' : 'option');
                let label = '';
                if (value !== null && value !== undefined && value !== '') {
                    label = isImageValue(value)
                        ? `<img class="q-detail-image" src="${escHtml(assetUrl(value))}" alt="Option ${escHtml(key)}" style="max-height:120px;margin-top:4px">`
                        : escHtml(String(value));
                }
                const tags = [
                    isKey(key) ? '<span class="badge badge-success">Correct answer</span>' : '',
                    isGiven(key) ? '<span class="badge badge-info">Selected</span>' : ''
                ].join(' ');
                return `
                    <div class="q-answer-row ${cls}">
                        <div class="q-status-dot"></div>
                        <div class="q-text"><strong>${escHtml(key)} ${tags}</strong>${label}</div>
                    </div>`;
            }).join('')}`;
    }

    content.innerHTML = `
        <div class="detail-meta-grid">
            <div class="detail-meta-item"><div class="meta-label">Selected</div>
                <div class="meta-value">${given === null ? 'Not answered' : escHtml(given)}</div></div>
            <div class="detail-meta-item"><div class="meta-label">Correct answer</div>
                <div class="meta-value">${escHtml(correct)}</div></div>
            <div class="detail-meta-item"><div class="meta-label">Marks</div>
                <div class="meta-value">${fmtMarks(q.marks_awarded)}</div></div>
        </div>

        <h4 class="detail-subhead">Question</h4>
        ${body}
        ${options}
    `;
    if (!panel.open) panel.showModal();
    content.scrollTop = 0;
}

async function openQuestionDetail(qid) {
    const panel = document.getElementById('questionDetail');
    const content = document.getElementById('questionDetailContent');

    document.querySelectorAll('#questionsTableBody tr.selected').forEach(tr => tr.classList.remove('selected'));
    document.querySelector(`#questionsTableBody tr[data-qid="${CSS.escape(qid)}"]`)?.classList.add('selected');

    document.getElementById('questionDetailTitle').textContent = 'Question detail';
    content.innerHTML = '<div class="loading-spinner"><div class="spinner"></div><p>Loading question…</p></div>';
    if (!panel.open) panel.showModal();
    panel.dataset.loading = qid;

    try {
        const q = await apiFetch(`/questions/${encodeURIComponent(qid)}`);
        // A slower earlier request must not overwrite a question opened after it.
        if (panel.dataset.loading !== qid) return;
        const s = q.stats || { attempts: 0, correct: 0, skipped: 0, distribution: {} };
        const accuracy = s.attempts ? Math.round((s.correct / s.attempts) * 100) : null;
        const typeLabel = QUESTION_TYPE_LABELS[q.question_type] || q.question_type;
        const num = v => (v === null || v === undefined ? '—' : String(v));

        // ── Meta ──
        const meta = [
            ['Type', `${escHtml(q.question_type)} <span class="sub-text" style="font-weight:400">${escHtml(typeLabel)}</span>`],
            ['Marks', `+${num(q.marks)}`],
            ['Negative', q.negative_marks ? `−${num(q.negative_marks)}` : '0'],
            ['Test', `<span style="font-size:13px">${escHtml(q.test_title) || '—'}</span>`],
            ['Section', `<span style="font-size:13px">${escHtml(q.section_name) || '—'}</span>`]
        ];
        if (q.kind === 'mock') {
            meta.push(
                ['Department', escHtml(q.department) || '—'],
                ['Bank section', `<span style="font-size:13px">${escHtml(q.source_section) || '—'}</span>`],
                ['Source', `<span style="font-size:13px">${escHtml(q.source_subject) || '—'}${q.year ? ` · ${escHtml(q.year)}` : ''}${q.source_question_no ? ` · Q${escHtml(String(q.source_question_no))}` : ''}</span>`],
                ['In bank', q.is_active ? 'Active' : 'Inactive']
            );
        }
        meta.push(
            ['Attempts', num(s.attempts)],
            ['Correct', num(s.correct)],
            ['Skipped', num(s.skipped)],
            ['Accuracy', accuracy === null ? '—' : `${accuracy}%`]
        );

        // ── Question body ──
        let body = '';
        if (q.question_text) {
            body += `<div class="q-detail-text">${escHtml(q.question_text)}</div>`;
        }
        if (q.image_url) {
            const src = assetUrl(q.image_url);
            body += `
                <img class="q-detail-image" src="${escHtml(src)}" alt="Question image"
                    style="margin-top:${q.question_text ? '10px' : '0'}">
                <a class="q-detail-image-link" href="${escHtml(src)}" target="_blank" rel="noopener">
                    Open image in new tab${q.image_filename ? ` (${escHtml(q.image_filename)})` : ''}
                </a>`;
        }
        if (!body) body = '<p class="sub-text">No question text or image stored.</p>';

        // ── Options / answer ──
        const dist = s.distribution || {};
        const responses = n => `${n} response${n === 1 ? '' : 's'}`;
        let answerHtml;

        if (q.question_type === 'NAT') {
            const range = (q.answer_min !== null && q.answer_min !== undefined && q.answer_max !== null && q.answer_max !== undefined)
                ? (q.answer_min === q.answer_max ? String(q.answer_min) : `${q.answer_min} to ${q.answer_max}`)
                : null;
            answerHtml = `
                <div class="q-answer-row correct">
                    <div class="q-status-dot"></div>
                    <div class="q-text">
                        <strong>Answer key: ${escHtml(q.correct_answer)}</strong>
                        ${range && range !== String(q.correct_answer).trim() ? `Accepted range: ${escHtml(range)}` : ''}
                    </div>
                </div>`;
        } else {
            // Legacy questions store option text; bank questions have their
            // options printed inside the image, so only the letters are known.
            let options = q.options;
            let entries = options && typeof options === 'object' ? Object.entries(options) : [];
            if (!entries.length) entries = ['A', 'B', 'C', 'D'].map(k => [k, null]);

            const keys = String(q.correct_answer || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
            const isKey = k => keys.includes(String(k).toUpperCase());

            answerHtml = entries.map(([key, value]) => {
                let label = '';
                if (value !== null && value !== undefined && value !== '') {
                    label = isImageValue(value)
                        ? `<img class="q-detail-image" src="${escHtml(assetUrl(value))}" alt="Option ${escHtml(key)}" style="max-height:120px;margin-top:4px">`
                        : escHtml(String(value));
                }
                const n = dist[key] || 0;
                return `
                    <div class="q-answer-row ${isKey(key) ? 'correct' : 'option'}">
                        <div class="q-status-dot"></div>
                        <div class="q-text">
                            <strong>${escHtml(key)}${isKey(key) ? ' · correct answer' : ''}</strong>
                            ${label}
                        </div>
                        <div class="q-answer-meta"><span>${responses(n)}</span></div>
                    </div>`;
            }).join('');

            if (!keys.length || !keys.every(k => entries.some(([e]) => String(e).toUpperCase() === k))) {
                answerHtml += `<p class="sub-text" style="margin-top:6px">Answer key as stored: <strong>${escHtml(q.correct_answer) || '—'}</strong></p>`;
            }
        }

        // NAT responses vary freely, so list the most common ones given.
        let natResponses = '';
        if (q.question_type === 'NAT') {
            const top = Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 10);
            if (top.length) {
                natResponses = `
                    <h4 class="detail-subhead">Most common responses</h4>
                    ${top.map(([ans, n]) => `
                        <div class="q-answer-row option">
                            <div class="q-status-dot"></div>
                            <div class="q-text"><strong>${escHtml(ans)}</strong></div>
                            <div class="q-answer-meta"><span>${responses(n)}</span></div>
                        </div>`).join('')}`;
            }
        }

        content.innerHTML = `
            <div class="detail-meta-grid">
                ${meta.map(([label, value]) => `
                    <div class="detail-meta-item">
                        <div class="meta-label">${label}</div>
                        <div class="meta-value">${value}</div>
                    </div>`).join('')}
            </div>

            <h4 class="detail-subhead">Question</h4>
            ${body}

            <h4 class="detail-subhead">${q.question_type === 'NAT' ? 'Answer' : 'Options'}</h4>
            ${answerHtml}
            ${natResponses}
        `;
    } catch (e) {
        if (panel.dataset.loading !== qid) return;
        content.innerHTML = `<p class="notice notice-alert">Error loading question: ${escHtml(e.message)}</p>`;
    }
}

function closeQuestionDetail() {
    document.getElementById('questionDetail').close();
}

// Esc, the Close button and a click on the backdrop all end here.
(function wireQuestionDialog() {
    const dlg = document.getElementById('questionDetail');
    if (!dlg) return;
    dlg.addEventListener('close', () => {
        delete dlg.dataset.loading;
        document.querySelectorAll('#questionsTableBody tr.selected').forEach(tr => tr.classList.remove('selected'));
    });
    // A click on the dialog element itself (not its contents) is the backdrop.
    dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
})();

// ── CSV Export ────────────────────────────────────────────────────────────────

// Downloads go through fetch rather than a plain link because the admin API is
// Bearer-authenticated; an <a href> would arrive without the token.
async function download(path, filename) {
    try {
        showToast('Preparing export…');
        const res = await fetch(`${API}${path}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (!res.ok) throw new Error(`Export failed (${res.status})`);

        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('Export downloaded');
    } catch (e) {
        showToast(e.message, 'error');
    }
}

const extFor = format => (format === 'csv' ? 'csv' : 'xlsx');
const today = () => new Date().toISOString().slice(0, 10);

// The roster export carries the on-screen filters, so the sheet matches the view.
function exportRoster(format = 'xlsx') {
    const params = rosterFilters();
    params.set('format', format);
    download(`/export/roster?${params}`, `mock-compliance_${today()}.${extFor(format)}`);
}

// One row per student per exam — the sheet to hand to a department office.
function exportMatrix(format = 'xlsx') {
    const params = new URLSearchParams();
    ['fExam:exam_id', 'fProgramme:programme', 'fDiscipline:discipline'].forEach(pair => {
        const [id, key] = pair.split(':');
        const v = (document.getElementById(id)?.value || '').trim();
        if (v) params.append(key, v);
    });
    params.set('format', format);
    download(`/export/matrix?${params}`, `student-exam-matrix_${today()}.${extFor(format)}`);
}

function exportUrl(type, format = 'xlsx') {
    const params = new URLSearchParams({ format });
    download(`/export/${type}?${params}`, `${type}_${today()}.${extFor(format)}`);
}

// Kept so the existing Attempts / Warnings buttons keep working.
function exportData(type, format = 'xlsx') {
    exportUrl(type === 'students' ? 'roster' : type, format);
}

// ── Pagination ────────────────────────────────────────────────────────────────

function renderPagination(containerId, total, limit, currentPage, loadFn) {
    const container = document.getElementById(containerId);
    if (!container) return;

    const totalPages = Math.ceil(total / limit);
    if (totalPages <= 1) { container.innerHTML = ''; return; }

    const start = (currentPage - 1) * limit + 1;
    const end   = Math.min(currentPage * limit, total);

    let html = `<span class="pagination-info">Showing ${start}–${end} of ${total}</span>`;

    html += `<button class="page-btn" onclick="${loadFn.name}(${currentPage - 1})" ${currentPage <= 1 ? 'disabled' : ''}>‹</button>`;

    // Window of pages to show
    const window = 2;
    for (let p = 1; p <= totalPages; p++) {
        if (p === 1 || p === totalPages || (p >= currentPage - window && p <= currentPage + window)) {
            html += `<button class="page-btn ${p === currentPage ? 'active' : ''}" onclick="${loadFn.name}(${p})">${p}</button>`;
        } else if (p === currentPage - window - 1 || p === currentPage + window + 1) {
            html += `<span class="page-btn" style="pointer-events:none;border-color:transparent;">…</span>`;
        }
    }

    html += `<button class="page-btn" onclick="${loadFn.name}(${currentPage + 1})" ${currentPage >= totalPages ? 'disabled' : ''}>›</button>`;

    container.innerHTML = html;
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', initAuth);

// ── Company mock tests ────────────────────────────────────────────────────────
//
// One section, three views: the list, the create/edit form (admins only) and a
// test's results. The server enforces every rule; the form only mirrors them
// (e.g. disabling fields that are locked once students have started).

const cm = {
    defaults: null,      // { instructions, sources: [{ value, label }] } — admins only
    currentId: null,     // test shown in the form or results view
    rollTimer: null,
    rollSeq: 0
};

const CM_STATE_BADGE = {
    open:     '<span class="badge badge-success">Open</span>',
    upcoming: '<span class="badge badge-info">Upcoming</span>',
    closed:   '<span class="badge badge-neutral">Closed</span>',
    inactive: '<span class="badge badge-danger">Inactive</span>'
};

const CM_STATUS_BADGE = {
    submitted:   '<span class="badge badge-success">Submitted</span>',
    in_progress: '<span class="badge badge-warning">In progress</span>',
    not_started: '<span class="badge badge-neutral">Not started</span>'
};

// Times are IST wall clock everywhere in this feature, whatever the
// browser's own zone is.
function cmFmtIst(ms) {
    if (!ms) return '—';
    return new Date(Number(ms)).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
    });
}

// A datetime-local value ("2026-11-15T10:00") for epoch ms, in IST.
function cmIstInputValue(ms) {
    return new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 16);
}

function cmSourceLabel(source) {
    if (source === 'OWN') return "Student's own dept";
    const match = cm.defaults?.sources.find(s => s.value === source);
    return match ? match.label : source;
}

function cmShow(view) {
    document.getElementById('cmListCard').style.display = view === 'list' ? '' : 'none';
    const form = document.getElementById('cmFormCard');
    if (form) form.style.display = view === 'form' ? '' : 'none';
    document.getElementById('cmResultsCard').style.display = view === 'results' ? '' : 'none';
}

async function cmLoadDefaults() {
    if (cm.defaults || access.role !== 'admin') return cm.defaults;
    cm.defaults = await apiFetch('/company-mocks/defaults');
    const select = document.getElementById('cmSource');
    select.innerHTML = cm.defaults.sources
        .map(s => `<option value="${escHtml(s.value)}">${escHtml(s.label)}</option>`).join('');
    return cm.defaults;
}

async function loadCompanyMocks() {
    cmShow('list');
    const tbody = document.getElementById('cmTableBody');
    tbody.innerHTML = `<tr><td colspan="7" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;
    try {
        await cmLoadDefaults().catch(() => null);
        const { tests } = await apiFetch('/company-mocks');
        if (!tests.length) {
            tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state">
                ${access.role === 'admin'
                    ? 'No company mock tests yet. Use "New company mock" to create one.'
                    : 'No company mock test includes students of your department yet.'}
            </div></td></tr>`;
            return;
        }
        tbody.innerHTML = tests.map(t => `
            <tr>
                <td>
                    <div class="name-cell">${escHtml(t.title)}</div>
                    <div class="sub-text">${escHtml(t.code)}${t.created_by ? ' · by ' + escHtml(t.created_by) : ''}</div>
                </td>
                <td>
                    <div>${cmFmtIst(t.starts_at_ms)}</div>
                    <div class="sub-text">to ${cmFmtIst(t.ends_at_ms)}</div>
                </td>
                <td>
                    <div>${t.total_questions} Q · ${t.duration_minutes} min</div>
                    <div class="sub-text">${escHtml(cmSourceLabel(t.question_source))} · ${t.max_attempts || 1} attempt${(t.max_attempts || 1) === 1 ? '' : 's'}${t.min_submit_minutes ? ` · submit after ${t.min_submit_minutes} min` : ''}</div>
                </td>
                <td class="num">${t.eligible_count}</td>
                <td class="num">${t.submitted_count}</td>
                <td>${CM_STATE_BADGE[t.state] || escHtml(t.state)}</td>
                <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-outline btn-sm" onclick="openCompanyResults(${t.id})">Results</button>
                    ${access.role === 'admin'
                        ? `<button type="button" class="btn btn-ghost btn-sm" onclick="openCompanyForm(${t.id})">Edit</button>`
                        : ''}
                </td>
            </tr>`).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="7" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

function cmSetError(message, details = {}) {
    const box = document.getElementById('cmFormError');
    if (!message) { box.style.display = 'none'; box.textContent = ''; return; }
    const lines = [message];
    if (details.unknown?.length) lines.push(`Not on the allow list: ${details.unknown.join(', ')}`);
    if (details.inactive?.length) lines.push(`Deactivated on the allow list: ${details.inactive.join(', ')}`);
    if (details.no_bank?.length) lines.push(`No question bank for their department: ${details.no_bank.join(', ')}`);
    box.textContent = lines.join('\n');
    box.style.display = 'block';
}

function cmLock(locked) {
    document.getElementById('cmLockNote').style.display = locked ? 'block' : 'none';
    document.querySelectorAll('#cmForm [data-lockable]').forEach(el => { el.disabled = locked; });
}

function cmUpdateSourceHint() {
    const source = document.getElementById('cmSource').value;
    document.getElementById('cmSourceHint').textContent = source === 'OWN'
        ? "Each student gets a paper from their own (primary) department, in the same section mix as that department's mock test. Everyone in a department gets the same questions."
        : 'Every student gets the same paper from this department, in the same section mix as its mock test.';
}

async function openCompanyForm(id = null) {
    try {
        await cmLoadDefaults();
    } catch (e) {
        return showToast('Could not load the form: ' + e.message, 'error');
    }
    cm.currentId = id;
    cmSetError(null);
    const form = document.getElementById('cmForm');
    form.reset();
    document.getElementById('cmId').value = id || '';
    document.getElementById('cmRollStatus').innerHTML = '';
    cmLock(false);

    if (id) {
        let data;
        try {
            data = await apiFetch(`/company-mocks/${id}`);
        } catch (e) {
            return showToast('Could not load the test: ' + e.message, 'error');
        }
        const t = data.test;
        document.getElementById('cmFormTitle').textContent = `Edit: ${t.title}`;
        document.getElementById('cmSubmitBtn').textContent = 'Save changes';
        document.getElementById('cmTitle').value = t.title;
        document.getElementById('cmSource').value = t.question_source;
        document.getElementById('cmQuestions').value = t.total_questions;
        document.getElementById('cmDuration').value = t.duration_minutes;
        document.getElementById('cmMaxAttempts').value = t.max_attempts || 1;
        document.getElementById('cmMinSubmit').value = t.min_submit_minutes || 0;
        document.getElementById('cmStartsAt').value = t.starts_at;
        document.getElementById('cmEndsAt').value = t.ends_at;
        document.getElementById('cmActive').checked = t.is_active;
        document.getElementById('cmRolls').value = (t.roll_numbers || []).join('\n');
        document.getElementById('cmInstructions').value = t.instructions || '';
        document.getElementById('cmDeleteBtn').style.display = t.has_attempts ? 'none' : '';
        cmLock(t.has_attempts);
        cmValidateRolls();
    } else {
        document.getElementById('cmFormTitle').textContent = 'New company mock';
        document.getElementById('cmSubmitBtn').textContent = 'Create test';
        document.getElementById('cmSource').value = 'OWN';
        document.getElementById('cmInstructions').value = cm.defaults.instructions;
        document.getElementById('cmDeleteBtn').style.display = 'none';
        // Default window: from the next full hour, for two hours.
        const nextHour = Math.ceil(Date.now() / 3600000) * 3600000;
        document.getElementById('cmStartsAt').value = cmIstInputValue(nextHour);
        document.getElementById('cmEndsAt').value = cmIstInputValue(nextHour + 2 * 3600000);
    }
    cmUpdateSourceHint();
    cmShow('form');
    document.getElementById('cmTitle').focus();
}

function closeCompanyForm() {
    loadCompanyMocks();
}

function resetCompanyInstructions() {
    if (cm.defaults) document.getElementById('cmInstructions').value = cm.defaults.instructions;
}

function cmScheduleRollCheck() {
    clearTimeout(cm.rollTimer);
    cm.rollTimer = setTimeout(cmValidateRolls, 400);
}

async function cmValidateRolls() {
    const status = document.getElementById('cmRollStatus');
    const text = document.getElementById('cmRolls').value;
    if (!text.trim()) { status.innerHTML = ''; return; }

    const seq = ++cm.rollSeq;
    try {
        const r = await apiFetch('/company-mocks/validate-rolls', {
            method: 'POST',
            body: JSON.stringify({ roll_numbers: text, question_source: document.getElementById('cmSource').value })
        });
        if (seq !== cm.rollSeq) return; // a newer check is on its way

        let summary = `<strong>${r.valid.length}</strong> valid`;
        if (r.valid.length) {
            const byPaper = {};
            r.valid.forEach(v => { byPaper[v.paper_key] = (byPaper[v.paper_key] || 0) + 1; });
            summary += ` (${Object.entries(byPaper).map(([k, n]) => `${escHtml(k)} paper: ${n}`).join(', ')})`;
        }
        const bad = [];
        if (r.unknown.length) bad.push(`<div class="cm-bad">${r.unknown.length} not on the allow list: <span class="cm-list">${r.unknown.map(escHtml).join(', ')}</span></div>`);
        if (r.inactive.length) bad.push(`<div class="cm-bad">${r.inactive.length} deactivated on the allow list: <span class="cm-list">${r.inactive.map(escHtml).join(', ')}</span></div>`);
        if (r.no_bank.length) bad.push(`<div class="cm-bad">${r.no_bank.length} with no question bank for their department: <span class="cm-list">${r.no_bank.map(n => `${escHtml(n.roll_number)} (${escHtml(n.discipline || '—')})`).join(', ')}</span></div>`);
        status.innerHTML = `<div>${summary}</div>${bad.join('')}`;
    } catch (e) {
        if (seq === cm.rollSeq) status.textContent = 'Could not check roll numbers: ' + e.message;
    }
}

async function submitCompanyForm(e) {
    e.preventDefault();
    cmSetError(null);
    const id = document.getElementById('cmId').value;
    const body = {
        title: document.getElementById('cmTitle').value.trim(),
        question_source: document.getElementById('cmSource').value,
        total_questions: Number(document.getElementById('cmQuestions').value),
        duration_minutes: Number(document.getElementById('cmDuration').value),
        max_attempts: Number(document.getElementById('cmMaxAttempts').value),
        min_submit_minutes: Number(document.getElementById('cmMinSubmit').value || 0),
        starts_at: document.getElementById('cmStartsAt').value,
        ends_at: document.getElementById('cmEndsAt').value,
        is_active: document.getElementById('cmActive').checked,
        roll_numbers: document.getElementById('cmRolls').value,
        instructions: document.getElementById('cmInstructions').value
    };

    const btn = document.getElementById('cmSubmitBtn');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = id ? 'Saving…' : 'Creating…';
    try {
        // Not apiFetch: a 400 here carries the offending roll numbers.
        const res = await fetch(`${API}/company-mocks${id ? '/' + id : ''}`, {
            method: id ? 'PUT' : 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            cmSetError(data.errors ? data.errors.join('\n') : (data.message || `Save failed (${res.status})`), data);
            return;
        }
        showToast(id ? 'Company mock updated' : 'Company mock created');
        openCompanyResults(data.id);
    } catch (err) {
        cmSetError('Could not reach the server: ' + err.message);
    } finally {
        btn.disabled = false;
        btn.textContent = label;
    }
}

async function deleteCompanyMock() {
    const id = document.getElementById('cmId').value;
    if (!id) return;
    if (!confirm('Delete this company mock test? This cannot be undone.')) return;
    try {
        await apiFetch(`/company-mocks/${id}`, { method: 'DELETE' });
        showToast('Company mock deleted');
        loadCompanyMocks();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

async function openCompanyResults(id) {
    cm.currentId = id;
    cmShow('results');
    const tbody = document.getElementById('cmResultsBody');
    const meta = document.getElementById('cmResultsMeta');
    tbody.innerHTML = `<tr><td colspan="10" class="loading-spinner"><div class="spinner"></div>Loading…</td></tr>`;
    meta.innerHTML = '';
    try {
        await cmLoadDefaults().catch(() => null);
        const { test: t, results } = await apiFetch(`/company-mocks/${id}`);
        document.getElementById('cmResultsTitle').textContent = t.title;
        const editBtn = document.getElementById('cmResultsEditBtn');
        if (editBtn) editBtn.onclick = () => openCompanyForm(id);

        const submitted = results.filter(r => r.status === 'submitted');
        const avg = submitted.length
            ? submitted.reduce((n, r) => n + r.score, 0) / submitted.length : null;
        const attemptsAllowed = t.max_attempts || 1;
        meta.innerHTML = `
            ${CM_STATE_BADGE[t.state] || ''}
            Start window ${cmFmtIst(t.starts_at_ms)} to ${cmFmtIst(t.ends_at_ms)} ·
            ${t.total_questions} questions · ${t.duration_minutes} min ·
            ${escHtml(cmSourceLabel(t.question_source))} ·
            ${attemptsAllowed} attempt${attemptsAllowed === 1 ? '' : 's'} allowed
            ${t.min_submit_minutes ? ` · submit only after ${t.min_submit_minutes} min` : ''}<br>
            <strong>${submitted.length}</strong> of ${results.filter(r => r.is_eligible).length} submitted
            ${avg !== null ? ` · average ${fmtScore(avg)}` : ''}
            ${t.papers?.length ? ` · papers: ${t.papers.map(p => `${escHtml(p.paper_key)} (${p.questions} Q)`).join(', ')}` : ''}`;

        tbody.innerHTML = results.length ? results.map(r => `
            <tr>
                <td class="num">${r.rank ?? '—'}</td>
                <td>
                    <div class="name-cell">${escHtml(r.name)}</div>
                    <div class="sub-text">${escHtml(r.email)}${r.is_eligible ? '' : ' · removed from list'}</div>
                </td>
                <td>${escHtml(r.roll_number)}</td>
                <td>${disciplineBadges(r)}</td>
                <td>${CM_STATUS_BADGE[r.status]}</td>
                <td class="score-cell">${r.score !== null ? `${fmtScore(r.score)} / ${fmtScore(r.max_score)}` : '—'}</td>
                <td class="num">${r.total_correct !== null ? `${r.total_correct} / ${r.total_wrong}` : '—'}</td>
                <td class="num">${fmtTime(r.time_taken_seconds)}</td>
                <td class="num">${r.attempts}</td>
                <td class="num">${r.violations || 0}${r.auto_submitted ? ' <span class="badge badge-danger">auto</span>' : ''}</td>
            </tr>`).join('')
            : `<tr><td colspan="10"><div class="empty-state">No students.</div></td></tr>`;
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="10" class="loading-spinner">Error: ${escHtml(e.message)}</td></tr>`;
    }
}

function closeCompanyResults() {
    loadCompanyMocks();
}

function exportCompanyResults() {
    if (!cm.currentId) return;
    download(`/company-mocks/${cm.currentId}/export`, `company-mock-${cm.currentId}_results_${today()}.xlsx`);
}

// Form listeners (the form is absent for a HOD).
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('cmForm')?.addEventListener('submit', submitCompanyForm);
    document.getElementById('cmRolls')?.addEventListener('input', cmScheduleRollCheck);
    document.getElementById('cmSource')?.addEventListener('change', () => {
        cmUpdateSourceHint();
        cmValidateRolls();
    });
});
