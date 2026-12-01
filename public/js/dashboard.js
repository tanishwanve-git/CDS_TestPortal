// dashboard.js - Student Dashboard Logic

// Automatically detect if running under /mock (module scope so all functions can use it)
const subpathMatch = window.location.pathname.match(/^(\/mock[^\/]*)/);
const BASE_PATH = subpathMatch ? subpathMatch[1] : '';
const API_BASE = `${BASE_PATH}/api`;

let allMockExams = [];     // cache for the rules modal
let allAvailableTests = []; // legacy fixed-paper tests
let allCompanyTests = [];   // company mock tests this roll number is on

document.addEventListener('DOMContentLoaded', async () => {
    const token = localStorage.getItem('token');
    if (!token) {
        window.location.href = `${BASE_PATH}/index.html`;
        return;
    }

    // ---------- Elements ----------
    const studentNameEl = document.getElementById('studentName');
    const userNameHeader = document.getElementById('userNameHeader');
    const avatarEl = document.getElementById('avatarLetter');
    const mockGrid = document.getElementById('mockExamsGrid');
    const availableGrid = document.getElementById('availableTestsGrid');
    const legacySection = document.getElementById('legacyTestsSection');
    const historyBody = document.getElementById('scoresTableBody');
    const testsTakenEl = document.getElementById('testsTaken');
    const testsRemainingEl = document.getElementById('testsRemaining');

    // ---------- Profile from localStorage (instant render) ----------
    const user = JSON.parse(localStorage.getItem('user') || '{}');

    // A head of department with no student account has nothing to see here;
    // the console is their home page.
    if (user.console_only) {
        window.location.href = `${BASE_PATH}/admin`;
        return;
    }

    const displayName = user.name || 'Student';

    if (studentNameEl) studentNameEl.innerText = displayName;
    if (userNameHeader) userNameHeader.innerText = displayName;
    if (avatarEl) avatarEl.innerText = displayName.charAt(0).toUpperCase();

    const rollEl = document.getElementById('studentRoll');
    const branchEl = document.getElementById('studentBranch');
    const programmeEl = document.getElementById('studentProgramme');
    if (rollEl) rollEl.innerText = user.roll_number ? `Roll no. ${user.roll_number}` : 'Roll no. —';
    if (branchEl) branchEl.innerText = user.branch || user.discipline || '—';
    if (programmeEl) {
        const prog = user.programme || '';
        if (prog) {
            programmeEl.innerText = prog;
            programmeEl.style.display = 'inline-flex';
        } else {
            programmeEl.style.display = 'none';
        }
    }

    // ---------- Logout ----------
    const logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', () => {
            localStorage.clear();
            window.location.href = `${BASE_PATH}/index.html`;
        });
    }

    // ---------- Admin Console Button Check ----------
    // Silently probe the admin API — if the JWT belongs to an admin or a head
    // of department, reveal the console button in the header.
    const adminConsoleBtn = document.getElementById('adminConsoleBtn');
    if (adminConsoleBtn) {
        fetch(`${API_BASE}/admin/me`, {
            headers: { 'Authorization': `Bearer ${token}` }
        }).then(res => (res.ok ? res.json() : null)).then(me => {
            if (!me) return;
            adminConsoleBtn.textContent = me.role === 'hod' ? 'HOD console' : 'Admin console';
            adminConsoleBtn.style.display = 'inline-flex';
            adminConsoleBtn.addEventListener('click', () => {
                window.location.href = `${BASE_PATH}/admin`;
            });
        }).catch(() => {});
    }

    // ---------- Fetch Dashboard Data ----------
    try {
        const authHeaders = { 'Authorization': `Bearer ${token}` };

        const [dashRes, mockRes, companyRes] = await Promise.all([
            fetch(`${API_BASE}/users/dashboard`, { headers: authHeaders }),
            fetch(`${API_BASE}/tests/mock`, { headers: authHeaders }),
            fetch(`${API_BASE}/tests/company`, { headers: authHeaders }).catch(() => null)
        ]);

        if (!dashRes.ok) throw new Error(dashRes.status);

        const { history, availableTests, mockHistory = [] } = await dashRes.json();
        allAvailableTests = availableTests;

        // The mock endpoint is new; a portal running an older server still renders.
        allMockExams = mockRes.ok ? (await mockRes.json()).exams : [];
        allCompanyTests = companyRes && companyRes.ok ? (await companyRes.json()).tests : [];

        // ---------- Company mock tests (only shown if this roll number has any) ----------
        const companySection = document.getElementById('companyTestsSection');
        const companyGrid = document.getElementById('companyTestsGrid');
        if (companySection && companyGrid) {
            companySection.style.display = allCompanyTests.length ? '' : 'none';
            companyGrid.innerHTML = allCompanyTests.map(renderCompanyCard).join('');
        }

        // ---------- Stats ----------
        // "Taken" / "Available" is meant to read as a partition of the
        // published exams — how many the student has covered at least once
        // vs. how many they haven't touched yet. Mock exams allow unlimited
        // re-attempts (by design — see listMockExams' `attempts` count per
        // exam), so counting mockHistory.length here previously counted every
        // individual re-attempt as another "taken" exam: re-attempting the
        // same exam 5 times inflated "Taken" by 5, while "Available" never
        // moved at all (it was just the flat count of published exams).
        // Counting distinct exams instead means a re-attempt changes neither
        // number, since that exam was already on the "taken" side of the
        // split from its first attempt.
        const untriedMockCount = allMockExams.filter(e => !(e.attempts > 0)).length;
        const takenMockCount = allMockExams.length - untriedMockCount;
        if (testsTakenEl) testsTakenEl.innerText = takenMockCount + history.length;
        if (testsRemainingEl) testsRemainingEl.innerText = untriedMockCount + availableTests.length;

        // ---------- Mock exam cards ----------
        if (mockGrid) {
            mockGrid.innerHTML = allMockExams.length === 0
                ? `<div class="panel"><div class="empty-state">
                       <h3>No mock test for your department yet</h3>
                       <p>Mock tests appear here once one is published for your discipline.</p>
                   </div></div>`
                : allMockExams.map(renderMockCard).join('');
        }

        // ---------- Legacy fixed tests (only shown if any still exist) ----------
        if (availableGrid && legacySection) {
            if (availableTests.length) {
                legacySection.style.display = '';
                availableGrid.innerHTML = availableTests.map(test => `
                    <div class="exam-card">
                        <div class="exam-card-body">
                            <div class="exam-title"><h3>${escapeHtml(test.title)}</h3></div>
                            <div class="exam-spec">${test.total_questions} questions &middot; ${test.duration_minutes} min</div>
                        </div>
                        <div class="exam-card-foot">
                            <button type="button" class="btn btn-primary btn-block" onclick="startTest(${test.id})">Start test</button>
                        </div>
                    </div>
                `).join('');
            } else {
                legacySection.style.display = 'none';
            }
        }

        // ---------- Combined score history, newest first ----------
        if (historyBody) {
            const rows = [
                ...mockHistory.map(r => ({
                    kind: 'mock',
                    id: r.attempt_id,
                    title: r.title,
                    date: r.submitted_at,
                    score: Number(r.score),
                    maxScore: Number(r.max_score),
                    correct: r.total_correct,
                    answered: r.total_answered
                })),
                ...history.map(r => ({
                    kind: 'legacy',
                    id: r.id,
                    testId: r.test_id,
                    title: r.title,
                    date: r.created_at,
                    score: Number(r.score),
                    maxScore: Number(r.total_questions) * 4,
                    correct: null,
                    answered: null
                }))
            ].sort((a, b) => new Date(b.date) - new Date(a.date));

            historyBody.innerHTML = rows.length === 0
                ? `<tr><td colspan="5"><div class="empty-state">
                       <h3>No attempts yet</h3><p>Your scores will appear here once you finish a test.</p>
                   </div></td></tr>`
                : rows.map(row => {
                    const accuracy = (row.answered && row.answered > 0)
                        ? `${Math.round((row.correct / row.answered) * 100)}%`
                        : '—';
                    const onclick = row.kind === 'mock'
                        ? `goToMockReview(${row.id})`
                        : `goToReview(${row.id}, ${row.testId})`;
                    return `
                    <tr>
                        <td><button type="button" class="row-link" onclick="${onclick}">${escapeHtml(row.title)}</button></td>
                        <td class="num">${row.date ? new Date(row.date).toLocaleDateString() : '—'}</td>
                        <td class="score-cell">${formatScore(row.score)} / ${formatScore(row.maxScore)}</td>
                        <td class="num">${accuracy}</td>
                        <td><span class="tag tag-quiet">Completed</span></td>
                    </tr>`;
                }).join('');
        }

    } catch (err) {
        console.error('Dashboard Error:', err);
        if (String(err.message).includes('401')) {
            localStorage.clear();
            window.location.href = `${BASE_PATH}/index.html`;
        }
    }

    // --- Modal Logic ---
    const rulesModal = document.getElementById('rulesModal');
    const closeRulesBtn = document.getElementById('closeRulesBtn');
    const cancelRulesBtn = document.getElementById('cancelRulesBtn');
    const startFinalBtn = document.getElementById('startFinalBtn');

    const closeModal = () => rulesModal.classList.remove('active');

    if (closeRulesBtn) closeRulesBtn.onclick = closeModal;
    if (cancelRulesBtn) cancelRulesBtn.onclick = closeModal;
    if (rulesModal) {
        rulesModal.onclick = (e) => {
            if (e.target === rulesModal) closeModal();
        };
    }

    // A company mock's start button stays locked until the student confirms
    // they have read the instructions.
    const ackCheckbox = document.getElementById('ackCheckbox');
    if (ackCheckbox && startFinalBtn) {
        ackCheckbox.onchange = () => {
            if (localStorage.getItem('pendingIsCompany') === '1') {
                startFinalBtn.disabled = !ackCheckbox.checked;
            }
        };
    }

    if (startFinalBtn) {
        startFinalBtn.onclick = async () => {
            const pendingExamId = localStorage.getItem('pendingMockExamId');
            const pendingTestId = localStorage.getItem('pendingTestId');

            startFinalBtn.disabled = true;
            const originalLabel = startFinalBtn.innerText;
            let arenaPage = 'test-arena.html';

            try {
                if (pendingExamId) {
                    // Ask the server to draw this attempt's paper before leaving the
                    // page — if the draw fails there is still somewhere to show it.
                    startFinalBtn.innerText = 'Preparing paper…';

                    const isCompany = localStorage.getItem('pendingIsCompany') === '1';
                    if (isCompany && !(ackCheckbox && ackCheckbox.checked)) {
                        startFinalBtn.disabled = true;
                        startFinalBtn.innerText = originalLabel;
                        return;
                    }
                    const res = await fetch(`${API_BASE}/tests/mock/${pendingExamId}/start`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${token}`
                        },
                        // The server refuses to start a company mock without this.
                        body: JSON.stringify({ acknowledged: isCompany ? ackCheckbox.checked : undefined })
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.message || 'Could not start the exam');

                    // A fresh sign-in for the length of the exam (see mockController).
                    if (data.session_token) localStorage.setItem('token', data.session_token);
                    localStorage.setItem('currentAttemptId', String(data.attemptId));
                    localStorage.removeItem('currentTestId');
                    localStorage.removeItem('pendingMockExamId');
                    localStorage.removeItem('pendingIsCompany');
                    arenaPage = 'exam-arena.html';
                } else if (pendingTestId) {
                    localStorage.setItem('currentTestId', pendingTestId);
                    localStorage.removeItem('currentAttemptId');
                } else {
                    return;
                }

                // Enter fullscreen before navigating (must follow a user click).
                try {
                    const el = document.documentElement;
                    if (el.requestFullscreen) await el.requestFullscreen();
                    else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
                } catch {
                    // Fullscreen may be blocked in some environments — proceed anyway
                }

                window.location.href = `${BASE_PATH}/${arenaPage}`;

            } catch (err) {
                alert('Could not start the exam: ' + err.message);
                startFinalBtn.disabled = false;
                startFinalBtn.innerText = originalLabel;
            }
        };
    }
});

// ---------- Rendering helpers ----------
function renderMockCard(exam) {
    const resuming = Boolean(exam.in_progress_attempt_id);
    const best = exam.best_score !== null && exam.best_score !== undefined
        ? `Best ${formatScore(Number(exam.best_score))} / ${exam.total_questions * 4}`
        : 'Not attempted';

    const sectionLabel = exam.section_count > 1
        ? `${exam.section_count} sections`
        : '1 section';

    const action = resuming ? 'Resume attempt' : (exam.attempts > 0 ? 'Re-attempt' : 'Start test');

    return `
        <div class="exam-card${exam.is_my_department ? ' is-mine' : ''}">
            <div class="exam-card-body">
                <div class="exam-title">
                    <h3>${escapeHtml(exam.title)}</h3>
                    ${exam.is_my_department
                        ? '<span class="tag tag-accent">Your branch</span>'
                        : '<span class="tag tag-quiet">Second major</span>'}
                </div>
                <div class="exam-spec">
                    ${exam.total_questions} questions &middot; ${exam.duration_minutes} min &middot; ${sectionLabel}
                </div>
                <div class="exam-history">
                    ${best} &middot; ${exam.attempts} attempt${exam.attempts === 1 ? '' : 's'}
                    &middot; bank of ${exam.bank_size.toLocaleString()}
                </div>
            </div>
            <div class="exam-card-foot">
                <button type="button" class="btn btn-primary btn-block" onclick="startMockExam(${exam.id})">${action}</button>
            </div>
        </div>
    `;
}

function formatScore(value) {
    if (value === null || value === undefined || Number.isNaN(value)) return '—';
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

// ---------- Start a mock exam (show rules first) ----------
function startMockExam(examId) {
    const exam = allMockExams.find(e => e.id === examId);
    if (!exam) return;

    document.getElementById('modalTestTitle').innerText = exam.title;
    document.getElementById('modalQCount').innerText = exam.total_questions;
    document.getElementById('modalDuration').innerText = `${exam.duration_minutes} min`;
    setRulesMode(null);
    const sectionsEl = document.getElementById('modalSections');
    if (sectionsEl) sectionsEl.innerText = exam.section_count;

    localStorage.setItem('pendingMockExamId', String(examId));
    localStorage.removeItem('pendingTestId');
    localStorage.removeItem('pendingIsCompany');

    document.getElementById('rulesModal').classList.add('active');
}

// ---------- Start a legacy fixed test ----------
function startTest(testId) {
    const test = allAvailableTests.find(t => t.id === testId);
    if (!test) return;

    document.getElementById('modalTestTitle').innerText = test.title;
    document.getElementById('modalQCount').innerText = test.total_questions;
    document.getElementById('modalDuration').innerText = `${test.duration_minutes} min`;
    setRulesMode(null);
    const sectionsEl = document.getElementById('modalSections');
    if (sectionsEl) sectionsEl.innerText = '—';

    localStorage.setItem('pendingTestId', String(testId));
    localStorage.removeItem('pendingMockExamId');
    localStorage.removeItem('pendingIsCompany');

    document.getElementById('rulesModal').classList.add('active');
}

// ---------- Go to Review ----------
function goToMockReview(attemptId) {
    localStorage.setItem('reviewAttemptId', String(attemptId));
    localStorage.removeItem('reviewResultId');
    window.location.href = `${BASE_PATH}/exam-review.html`;
}

function goToReview(resultId, testId) {
    localStorage.setItem('reviewResultId', resultId);
    localStorage.setItem('reviewTestId', testId);
    localStorage.removeItem('reviewAttemptId');
    window.location.href = `${BASE_PATH}/review.html`;
}

// ---------- Company mock tests ----------

function formatIst(ms) {
    if (!ms) return '—';
    return new Date(Number(ms)).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
        hour: '2-digit', minute: '2-digit'
    });
}

function renderCompanyCard(test) {
    const resuming = Boolean(test.in_progress_attempt_id);
    const allowed = test.max_attempts || 1;
    const scoreLine = test.best_score !== null && test.best_score !== undefined
        ? `Your score ${formatScore(Number(test.best_score))} / ${formatScore(Number(test.max_score))}`
        : 'Not attempted';
    const attemptsLine = `${test.attempts_used} of ${allowed} attempt${allowed === 1 ? '' : 's'} used`;
    const reviewBtn = test.best_attempt_id
        ? `<button type="button" class="btn btn-outline btn-block" onclick="goToMockReview(${test.best_attempt_id})">View result</button>`
        : '';

    let tag;
    let foot;
    if (resuming) {
        // Started inside the start window: resumable until their own time runs
        // out, even after the window has closed.
        tag = '<span class="tag tag-accent">In progress</span>';
        foot = `<button type="button" class="btn btn-primary btn-block" onclick="startCompanyTest(${test.id})">Resume attempt</button>`;
    } else if (test.state === 'upcoming') {
        tag = '<span class="tag tag-quiet">Upcoming</span>';
        foot = `<div class="foot-note">You can start from ${escapeHtml(formatIst(test.starts_at_ms))}</div>`;
    } else if (test.state === 'closed') {
        tag = '<span class="tag tag-quiet">Closed</span>';
        foot = reviewBtn || '<div class="foot-note">The start window has closed. You did not attempt this test.</div>';
    } else if (test.attempts_left > 0) {
        tag = '<span class="tag tag-accent">Open</span>';
        foot = `<button type="button" class="btn btn-primary btn-block" onclick="startCompanyTest(${test.id})">${test.attempts_used > 0 ? 'Re-attempt' : 'Start test'}</button>`;
    } else {
        tag = '<span class="tag tag-quiet">Completed</span>';
        foot = reviewBtn || '<div class="foot-note">No attempts left.</div>';
    }

    return `
        <div class="exam-card is-company${test.state === 'closed' ? ' is-closed' : ''}">
            <div class="exam-card-body">
                <div class="exam-title">
                    <h3>${escapeHtml(test.title)}</h3>
                    ${tag}
                </div>
                <div class="exam-spec">
                    ${test.total_questions} questions &middot; ${test.duration_minutes} min
                </div>
                <div class="exam-spec" style="margin-top:4px;">
                    Start between ${escapeHtml(formatIst(test.starts_at_ms))} &ndash; ${escapeHtml(formatIst(test.ends_at_ms))}
                </div>
                <div class="exam-history">${scoreLine} &middot; ${attemptsLine}</div>
            </div>
            <div class="exam-card-foot">${foot}</div>
        </div>
    `;
}

// Switches the pre-start modal between the standard rules and a company
// mock's own instructions (with the required acknowledgement).
function setRulesMode(companyTest) {
    const standard = document.getElementById('standardRules');
    const company = document.getElementById('companyRules');
    const ack = document.getElementById('ackCheckbox');
    const startBtn = document.getElementById('startFinalBtn');
    const label = document.getElementById('modalSectionsLabel');
    const sections = document.getElementById('modalSections');

    if (companyTest) {
        if (standard) standard.style.display = 'none';
        if (company) company.style.display = '';
        document.getElementById('companyInstructions').textContent = companyTest.instructions || '';
        if (ack) ack.checked = false;
        if (startBtn) {
            startBtn.disabled = true;
            startBtn.innerText = companyTest.in_progress_attempt_id ? 'Resume test' : 'Start test';
        }
        if (label) label.innerText = 'Start by';
        if (sections) sections.innerText = formatIst(companyTest.ends_at_ms);
    } else {
        if (standard) standard.style.display = '';
        if (company) company.style.display = 'none';
        if (startBtn) { startBtn.disabled = false; startBtn.innerText = 'Start test'; }
        if (label) label.innerText = 'Sections';
    }
}

function startCompanyTest(examId) {
    const test = allCompanyTests.find(t => t.id === examId);
    if (!test) return;

    document.getElementById('modalTestTitle').innerText = test.title;
    document.getElementById('modalQCount').innerText = test.total_questions;
    document.getElementById('modalDuration').innerText = `${test.duration_minutes} min`;
    setRulesMode(test);

    localStorage.setItem('pendingMockExamId', String(examId));
    localStorage.setItem('pendingIsCompany', '1');
    localStorage.removeItem('pendingTestId');

    document.getElementById('rulesModal').classList.add('active');
}
