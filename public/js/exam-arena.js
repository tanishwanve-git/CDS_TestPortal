// exam-arena.js — the exam arena for randomised mock exams.
//
// Differences from the legacy test-arena.js, all of them deliberate:
//   · one clock for the whole paper instead of a locked timer per section, so a
//     student can move between sections and questions until they submit;
//   · the clock is the server's, derived from the attempt's `started_at`, so
//     reloading (or closing and reopening) the tab cannot buy extra time;
//   · every answer is autosaved to the server as it is given, so a crashed
//     browser resumes where it left off rather than losing the attempt;
//   · questions are images (the question text and its options are a single PNG
//     crop from the source paper), so the UI renders the image and supplies its
//     own answer controls beneath it.

// The portal can be reverse-proxied under a /mock (or /mock_test) subpath. The
// page filename deliberately does NOT start with "mock" — this regex would
// otherwise swallow it and point every API call at a path that doesn't exist.
const subpathMatch = window.location.pathname.match(/^(\/mock[^\/]*)\//);
const BASE_PATH = subpathMatch ? subpathMatch[1] : '';
const API_BASE = `${BASE_PATH}/api`;

// `let`: replaced by the fresh session token the server sends with the paper.
let token = localStorage.getItem('token');

// Demo mode: an admin trying a test from the console opens this page as
// exam-arena.html?demo=<id>. Same exam, but the attempt lives in the admin
// API's demo store, and "home" is the console rather than the dashboard. A
// student's own currentAttemptId is never read or touched in demo mode.
const DEMO_ID = new URLSearchParams(window.location.search).get('demo');
const IS_DEMO = Boolean(DEMO_ID);
const attemptId = IS_DEMO ? DEMO_ID : localStorage.getItem('currentAttemptId');
const ATTEMPT_API = IS_DEMO ? `${API_BASE}/admin/demo/attempt` : `${API_BASE}/tests/mock/attempt`;
const HOME_URL = IS_DEMO ? `${BASE_PATH}/admin` : `${BASE_PATH}/dashboard.html`;

// Where an already-submitted attempt goes: the student's review page, or for a
// demo, back to the console.
function leaveSubmittedAttempt() {
    if (IS_DEMO) {
        window.location.href = HOME_URL;
        return;
    }
    localStorage.removeItem('currentAttemptId');
    localStorage.setItem('reviewAttemptId', attemptId);
    window.location.href = `${BASE_PATH}/exam-review.html`;
}

// ---------- State ----------
let attempt = null;
let sections = [];        // [{ section_name, questions: [...] }]
let flatQuestions = [];   // every question in paper order, with sectionIndex attached
let currentIndex = 0;     // index into flatQuestions
let answers = {};         // { questionId: "A" | "12.5" }
let visited = new Set();  // question ids the student has looked at
let timerInterval = null;
let deadline = null;      // epoch ms
let isSubmitting = false;
let violationCount = 0;
// Company mocks may forbid submitting by hand before a minimum time. Until
// then the Submit button stays off and counts down. Auto-submits (time up,
// proctoring) ignore this — performSubmit(true) never looks at it.
let submitUnlockAt = 0;   // epoch ms; 0 = no lock

// ---------- Local cache ----------
// Answers live on the server, but a copy in sessionStorage means a reload inside
// a flaky network still shows what was typed.
const ANSWERS_KEY = IS_DEMO ? `demoAnswers_${attemptId}` : `mockAnswers_${attemptId}`;

// ---------- Proctoring ----------
// A single fullscreen exit / tab switch only shows a warning — it does not by
// itself submit the exam. But a student who dismisses that warning and simply
// stays outside fullscreen (without triggering another visibilitychange or
// fullscreenchange event) previously had unlimited time outside the exam with
// no further consequence. This grace timer closes that gap: once out of
// compliance, the exam auto-submits if the student hasn't returned to
// fullscreen within FULLSCREEN_GRACE_MS, regardless of whether a second
// discrete violation event ever fires.
const FULLSCREEN_GRACE_MS = 10000; // 10 seconds
let graceTimeoutId = null;
let graceCountdownId = null;
let graceDeadline = null;
let autoSubmittedByTimeout = false;

function isCompliant() {
    return !document.hidden && Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function updateGraceCountdownDisplay() {
    const el = document.getElementById('violationCountdown');
    if (!el || !graceDeadline) return;
    const secsLeft = Math.max(0, Math.ceil((graceDeadline - Date.now()) / 1000));
    el.innerText = secsLeft;
}

function startGraceCountdown() {
    if (graceTimeoutId) return; // already counting down towards an earlier deadline
    graceDeadline = Date.now() + FULLSCREEN_GRACE_MS;
    updateGraceCountdownDisplay();
    graceCountdownId = setInterval(updateGraceCountdownDisplay, 250);
    graceTimeoutId = setTimeout(() => {
        if (isSubmitting || isCompliant()) return;
        autoSubmittedByTimeout = true;
        removeSecurityListeners();
        performSubmit(true);
    }, FULLSCREEN_GRACE_MS);
}

function stopGraceCountdown() {
    if (graceTimeoutId) { clearTimeout(graceTimeoutId); graceTimeoutId = null; }
    if (graceCountdownId) { clearInterval(graceCountdownId); graceCountdownId = null; }
    graceDeadline = null;
}

// Violations are persisted to the server the instant they happen (see
// logViolation on the backend) instead of only reaching it inside the final
// submit call. Previously violationCount lived purely in this page's memory,
// so a refresh reset it to 0 — the student could refresh their way out of an
// impending 2nd-violation auto-submit, or just submit at the end with a
// clean-looking violation count despite having left fullscreen repeatedly.
// The server's count is authoritative here: it's what decides whether this
// is shown as the one warning or treated as the 2nd strike.
async function handleViolation() {
    if (isSubmitting) return;

    let count = violationCount + 1; // optimistic fallback if the request below fails
    try {
        const res = await fetch(`${ATTEMPT_API}/${attemptId}/violation`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.ok) {
            const data = await res.json();
            if (typeof data.violation_count === 'number') count = data.violation_count;
        }
    } catch { /* offline for a moment — fall back to counting locally */ }

    if (isSubmitting) return; // a submit may have gone through while this was in flight
    violationCount = count;

    if (violationCount <= 1) {
        document.getElementById('violationOverlay').classList.add('show');
        startGraceCountdown();
    } else {
        stopGraceCountdown();
        removeSecurityListeners();
        performSubmit(true);
    }
}

function dismissWarning() {
    document.getElementById('violationOverlay').classList.remove('show');
}

// Re-requests fullscreen from the "Go to fullscreen" button. Compliance is
// only ever confirmed by the resulting fullscreenchange event (see
// noteCompliance below) — this does not hide the warning itself, so a
// blocked or dismissed browser prompt correctly leaves the countdown running.
async function goFullscreen() {
    try {
        const el = document.documentElement;
        if (el.requestFullscreen) await el.requestFullscreen();
        else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
    } catch { /* blocked — overlay stays up, grace timer keeps running */ }
}

// Exiting fullscreen fires both a fullscreenchange AND a visibilitychange
// event in most browsers, and a single exit can also briefly toggle
// document.hidden mid-transition (e.g. pressing the OS/browser fullscreen key
// instead of using the in-page button). Without this guard each of those
// events called handleViolation() independently, so one real exit could
// register as two violations and auto-submit almost immediately — long
// before the 10-second grace period the student was shown. outOfCompliance
// makes violation detection edge-triggered: only the transition FROM
// compliant TO non-compliant counts as a new violation; everything else
// while already out of compliance is a no-op, and returning to compliance
// always just clears the grace timer.
let outOfCompliance = false;

function noteNonCompliance() {
    if (outOfCompliance) return; // still the same episode — not a new violation
    outOfCompliance = true;
    handleViolation();
}

function noteCompliance() {
    if (!outOfCompliance) return;
    outOfCompliance = false;
    stopGraceCountdown();
    dismissWarning();
    sendHeartbeat(); // resync promptly rather than waiting for the next tick
}

function onVisibilityChange() {
    if (document.hidden) {
        noteNonCompliance();
    } else if (isCompliant()) {
        noteCompliance();
    }
}

function onFullscreenChange() {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        noteNonCompliance();
    } else if (isCompliant()) {
        noteCompliance();
    }
}

// A refresh drops fullscreen and never re-attaches the listeners above until
// the student chooses to click back in — so noteNonCompliance() never fires,
// handleViolation() is never called, and nothing stops them sitting outside
// the exam (switching tabs, browsing elsewhere) for as long as they like.
// This heartbeat is the backstop for exactly that case: while — and only
// while — this tab can see it's actually compliant, it pings the server every
// few seconds. The moment compliance is lost, refresh or not, the pings just
// stop. If the server goes too long without one, it treats that silence as a
// violation the instant contact resumes (see logHeartbeat), so a refresh can
// buy a few seconds but never an unmonitored, unpunished stretch of tab
// switching.
const HEARTBEAT_INTERVAL_MS = 5000;
let heartbeatIntervalId = null;

async function sendHeartbeat() {
    if (isSubmitting || !isCompliant()) return;
    try {
        const res = await fetch(`${ATTEMPT_API}/${attemptId}/heartbeat`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 409) {
            // The server decided on its own that this attempt is over — it
            // caught an out-of-compliance gap this tab never saw itself.
            stopHeartbeat();
            removeSecurityListeners();
            isSubmitting = true;
            leaveSubmittedAttempt();
            return;
        }
        if (res.ok) {
            const data = await res.json();
            if (typeof data.violation_count === 'number' && data.violation_count > violationCount) {
                violationCount = data.violation_count;
            }
            // The server counted time away from the exam after a reload as a
            // violation. Say so: the next one submits the test.
            if (data.away_violation) {
                showToast('You were away from the exam after reloading the page. This counts as a warning: ' +
                    'one more and your test is submitted automatically.');
            }
        }
    } catch { /* offline for a moment — the next tick tries again */ }
}

function startHeartbeat() {
    if (heartbeatIntervalId) return;
    sendHeartbeat();
    heartbeatIntervalId = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
    if (heartbeatIntervalId) { clearInterval(heartbeatIntervalId); heartbeatIntervalId = null; }
}

function attachSecurityListeners() {
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    startHeartbeat();
}

function removeSecurityListeners() {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    stopGraceCountdown();
    stopHeartbeat();
}

// ---------- Boot ----------
document.addEventListener('DOMContentLoaded', async () => {
    if (!token || !attemptId) {
        window.location.href = HOME_URL;
        return;
    }

    try {
        const res = await fetch(`${ATTEMPT_API}/${attemptId}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        if (res.status === 409) {
            // Already submitted — send them to the review rather than a dead page.
            leaveSubmittedAttempt();
            return;
        }
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || 'Could not load the exam');

        const data = await res.json();
        // Opening the paper renews the sign-in, so it cannot expire before the
        // final submit even if the student signed in days ago.
        if (data.session_token) {
            token = data.session_token;
            localStorage.setItem('token', token);
        }
        attempt = data.attempt;
        sections = data.sections;

        // Restore the true violation count from the server rather than
        // starting this fresh page back at 0 — see the comment on
        // handleViolation above for why that matters.
        violationCount = attempt.violation_count || 0;

        // Server-side answers win; the local cache only fills gaps.
        const cached = JSON.parse(sessionStorage.getItem(ANSWERS_KEY) || '{}');
        answers = { ...cached, ...data.savedAnswers };

        flatQuestions = [];
        sections.forEach((section, sIdx) => {
            section.questions.forEach(q => {
                flatQuestions.push({ ...q, sectionIndex: sIdx, sectionName: section.section_name });
            });
        });

        if (!flatQuestions.length) throw new Error('This attempt has no questions');

        document.getElementById('testTitle').innerText = IS_DEMO ? `Demo: ${attempt.title}` : attempt.title;
        document.getElementById('qOfTotal').innerText = `of ${flatQuestions.length}`;

        deadline = Date.now() + attempt.seconds_remaining * 1000;
        const lockSeconds = Number(attempt.min_submit_seconds_remaining) || 0;
        submitUnlockAt = lockSeconds > 0 ? Date.now() + lockSeconds * 1000 : 0;
        updateSubmitLock();

        renderSectionTabs();
        renderPalette();
        renderQuestion(0);
        startTimer();
        preloadImages();

        if (attempt.seconds_remaining <= 0) {
            // The clock already ran out while they were away — submit what was saved.
            await performSubmit(true);
            return;
        }

        // ── Fullscreen entry ──────────────────────────────────────────────
        const fsOverlay = document.getElementById('fsEntryOverlay');
        const tryFullscreen = async () => {
            try {
                const el = document.documentElement;
                if (el.requestFullscreen) await el.requestFullscreen();
                else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
            } catch { /* blocked — proceed without fullscreen */ }
            fsOverlay.classList.remove('show');
            attachSecurityListeners();
        };

        if (!document.fullscreenElement && !document.webkitFullscreenElement) {
            fsOverlay.classList.add('show');
            fsOverlay.addEventListener('click', tryFullscreen, { once: true });
        } else {
            attachSecurityListeners();
        }

    } catch (err) {
        alert('Error loading exam: ' + err.message);
        window.location.href = HOME_URL;
    }
});

// ---------- Rendering ----------
function imageSrc(url) {
    if (!url) return '';
    return url.startsWith('/') ? `${BASE_PATH}${url}` : url;
}

// Browsers fetch each PNG on demand; warming the next few keeps navigation snappy
// without pulling all 50 images at once.
function preloadImages() {
    const warm = (from, count) => {
        for (let i = from; i < Math.min(from + count, flatQuestions.length); i++) {
            const img = new Image();
            img.src = imageSrc(flatQuestions[i].image_url);
        }
    };
    warm(0, 5);
    window.__warmFrom = warm;
}

function renderSectionTabs() {
    const tabs = document.getElementById('sectionTabs');
    // A single-section paper has nothing to switch between.
    if (sections.length <= 1) {
        tabs.style.display = 'none';
        return;
    }
    tabs.innerHTML = sections.map((s, i) => `
        <button type="button" class="section-tab" data-section="${i}" onclick="goToSection(${i})">
            ${escapeHtml(s.section_name)}<span class="tab-count">${s.questions.length}</span>
        </button>
    `).join('');
}

function renderPalette() {
    const body = document.getElementById('paletteBody');
    let n = 0;
    let html = '';

    sections.forEach((section, sIdx) => {
        if (sections.length > 1) {
            html += `<div class="palette-section-label">${escapeHtml(section.section_name)}</div>`;
        }
        html += '<div class="palette-grid compact">';
        section.questions.forEach(() => {
            const idx = n++;
            html += `<div class="palette-box" id="palette-${idx}" onclick="renderQuestion(${idx})">${idx + 1}</div>`;
        });
        html += '</div>';
    });

    body.innerHTML = html;
}

function updatePaletteUI() {
    flatQuestions.forEach((q, i) => {
        const box = document.getElementById(`palette-${i}`);
        if (!box) return;
        box.className = 'palette-box';
        if (visited.has(q.id)) box.classList.add('visited');
        if (answers[q.id] !== undefined && answers[q.id] !== '') box.classList.add('answered');
        if (i === currentIndex) box.classList.add('active');
    });

    document.querySelectorAll('.section-tab').forEach(tab => {
        tab.classList.toggle('active', Number(tab.dataset.section) === flatQuestions[currentIndex].sectionIndex);
    });
}

// Restricts what can end up in a NAT (numerical answer type) field to a
// valid float: digits, at most one leading '-', at most one '.'. Runs on
// every keystroke and paste, so free-form text can never be typed or pasted
// in — previously the field was a plain text input with no restriction at
// all, only a hint saying "enter a number only".
function sanitizeNatInput(raw) {
    let s = String(raw).replace(/[^0-9.\-]/g, '');
    const negative = s.startsWith('-');
    s = s.replace(/-/g, '');
    const dot = s.indexOf('.');
    if (dot !== -1) {
        s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
    }
    return (negative ? '-' : '') + s;
}

function renderQuestion(index) {
    currentIndex = index;
    const q = flatQuestions[index];
    visited.add(q.id);

    document.getElementById('currentQNum').innerText = index + 1;
    document.getElementById('qMarks').innerText =
        `${q.sectionName} · +${q.marks} marks, ${q.negative_marks > 0 ? `−${q.negative_marks}` : 'no'} negative`;

    const src = imageSrc(q.image_url);
    document.getElementById('qText').innerHTML = `
        <div class="q-image-wrap">
            <img class="q-image" src="${src}" alt="Question ${index + 1}"
                 onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'q-loading',innerText:'This question image could not be loaded. Please inform the invigilator.'}))">
            <button type="button" class="q-image-zoom" onclick="openLightbox('${src}')">Enlarge</button>
        </div>`;

    const list = document.getElementById('optionsList');

    if (q.question_type === 'NAT') {
        const stored = answers[q.id] ?? '';
        list.innerHTML = `
            <li>
                <input type="text" inputmode="decimal" class="nat-input" id="natInput"
                       value="${escapeHtml(stored)}" placeholder="Numerical answer"
                       autocomplete="off">
                <div class="nat-hint">Numerical answer type — enter a number only, e.g. 12.5 or &minus;3.</div>
            </li>`;
        const input = document.getElementById('natInput');
        input.addEventListener('input', () => {
            const cursor = input.selectionStart;
            const before = input.value;
            const sanitized = sanitizeNatInput(before);
            if (sanitized !== before) {
                input.value = sanitized;
                const newPos = Math.max(0, cursor - (before.length - sanitized.length));
                input.setSelectionRange(newPos, newPos);
            }
            setAnswer(q.id, input.value);
        });
    } else {
        list.innerHTML = q.options.map(letter => {
            const selected = answers[q.id] === letter;
            return `
            <li class="option-item${selected ? ' selected' : ''}" onclick="selectOption(${q.id}, '${letter}')">
                <input type="radio" name="q_opt" value="${letter}" ${selected ? 'checked' : ''}>
                <span class="opt-letter">${letter}</span>
            </li>`;
        }).join('');
    }

    document.getElementById('prevBtn').disabled = index === 0;
    document.getElementById('nextBtn').innerText =
        index === flatQuestions.length - 1 ? 'Save & review' : 'Save & next';

    updatePaletteUI();
    if (window.__warmFrom) window.__warmFrom(index + 1, 3);
}

function goToSection(sectionIndex) {
    const first = flatQuestions.findIndex(q => q.sectionIndex === sectionIndex);
    if (first >= 0) renderQuestion(first);
}

// ---------- Answering ----------
function selectOption(questionId, letter) {
    // Clicking the selected option again clears it.
    setAnswer(questionId, answers[questionId] === letter ? '' : letter);
    renderQuestion(currentIndex);
}

function setAnswer(questionId, value) {
    const clean = String(value ?? '').trim();
    if (clean === '') delete answers[questionId];
    else answers[questionId] = clean;

    sessionStorage.setItem(ANSWERS_KEY, JSON.stringify(answers));
    updatePaletteUI();
    queueAutosave(questionId, clean);
}

// Autosave is debounced per question so typing a NAT answer doesn't fire a
// request per keystroke.
const autosaveTimers = {};
function queueAutosave(questionId, value) {
    clearTimeout(autosaveTimers[questionId]);
    autosaveTimers[questionId] = setTimeout(() => saveAnswer(questionId, value), 500);
}

async function saveAnswer(questionId, value) {
    const note = document.getElementById('autosaveNote');
    try {
        const res = await fetch(`${ATTEMPT_API}/${attemptId}/answer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ questionId, answer: value })
        });
        if (!res.ok) throw new Error('save failed');
        if (note) {
            note.innerText = 'Saved';
            note.classList.remove('stale');
        }
    } catch {
        // Not fatal — the final submit sends every answer again.
        if (note) {
            note.innerText = 'Offline — answers sent on submit';
            note.classList.add('stale');
        }
    }
}

function clearCurrentResponse() {
    const q = flatQuestions[currentIndex];
    setAnswer(q.id, '');
    renderQuestion(currentIndex);
}

// ---------- Timer ----------
function startTimer() {
    if (timerInterval) clearInterval(timerInterval);
    tick();
    timerInterval = setInterval(tick, 1000);
}

function tick() {
    const left = Math.max(0, Math.floor((deadline - Date.now()) / 1000));
    const badge = document.getElementById('timerBadge');

    const h = Math.floor(left / 3600);
    const m = Math.floor((left % 3600) / 60);
    const s = left % 60;
    document.getElementById('timeRemaining').innerText = h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;

    badge.classList.toggle('safe', left > 300);
    updateSubmitLock();

    if (left <= 0) {
        clearInterval(timerInterval);
        performSubmit(true);
    }
}

// ---------- Submit ----------
const submitModal = document.getElementById('submitModal');

function submitLocked() {
    return submitUnlockAt > 0 && Date.now() < submitUnlockAt;
}

// Keeps the Submit button in step with the minimum-time rule; called every
// clock tick.
function updateSubmitLock() {
    const btn = document.getElementById('submitTestBtn');
    if (!btn || isSubmitting) return;
    if (submitLocked()) {
        const left = Math.ceil((submitUnlockAt - Date.now()) / 1000);
        const m = Math.floor(left / 60);
        const s = left % 60;
        btn.disabled = true;
        btn.dataset.locked = '1';
        btn.innerText = `Submit available in ${m}:${String(s).padStart(2, '0')}`;
        btn.title = `You can submit after ${attempt?.min_submit_minutes || ''} minutes`;
    } else if (btn.dataset.locked) {
        delete btn.dataset.locked;
        btn.disabled = false;
        btn.innerText = 'Submit final test';
        btn.title = '';
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('prevBtn').onclick = () => {
        if (currentIndex > 0) renderQuestion(currentIndex - 1);
    };

    document.getElementById('nextBtn').onclick = () => {
        if (currentIndex < flatQuestions.length - 1) renderQuestion(currentIndex + 1);
        else document.getElementById('submitTestBtn').click();
    };

    document.getElementById('clearBtn').onclick = clearCurrentResponse;

    document.getElementById('submitTestBtn').onclick = () => {
        if (submitLocked()) return;
        const answered = Object.keys(answers).length;
        const unanswered = flatQuestions.length - answered;
        document.getElementById('submitModalBody').innerText =
            `You have answered ${answered} of ${flatQuestions.length} questions` +
            (unanswered ? `, leaving ${unanswered} unanswered.` : '.') +
            ' Once submitted you cannot change your answers.';
        submitModal.classList.add('active');
    };

    document.getElementById('cancelSubmitBtn').onclick = () => submitModal.classList.remove('active');
    submitModal.addEventListener('click', e => {
        if (e.target === submitModal) submitModal.classList.remove('active');
    });

    document.getElementById('confirmSubmitBtn').onclick = async () => {
        submitModal.classList.remove('active');
        if (submitLocked()) return;
        await performSubmit(false);
    };

    document.getElementById('backToDashboardBtn').onclick = () => {
        window.location.href = HOME_URL;
    };
    if (IS_DEMO) {
        // A demo has no student review page; the result modal's score is it.
        document.getElementById('backToDashboardBtn').innerText = 'Back to console';
        document.getElementById('reviewAttemptBtn').style.display = 'none';
    }

    document.getElementById('reviewAttemptBtn').onclick = () => {
        localStorage.setItem('reviewAttemptId', attemptId);
        window.location.href = `${BASE_PATH}/exam-review.html`;
    };
});

async function performSubmit(auto) {
    if (isSubmitting) return;
    isSubmitting = true;

    removeSecurityListeners();
    dismissWarning();
    clearInterval(timerInterval);

    const btn = document.getElementById('submitTestBtn');
    if (btn) { btn.disabled = true; btn.innerText = 'Submitting…'; }

    try {
        const res = await fetch(`${ATTEMPT_API}/${attemptId}/submit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({
                answers,
                violation_count: violationCount,
                auto_submitted: Boolean(auto)
            })
        });

        const data = await res.json();

        if (!res.ok && res.status !== 409) {
            throw Object.assign(new Error(data.message || 'Submission failed'), {
                lockSeconds: data.min_submit_seconds_remaining
            });
        }

        sessionStorage.removeItem(ANSWERS_KEY);
        if (!IS_DEMO) localStorage.removeItem('currentAttemptId');

        document.getElementById('scoreDisplay').innerText =
            `${formatScore(data.score)} / ${formatScore(data.maxScore)}`;
        document.getElementById('resultSummary').innerHTML = `
            <strong>${data.totalCorrect}</strong> correct ·
            <strong>${data.totalWrong}</strong> incorrect ·
            <strong>${flatQuestions.length - (data.totalAnswered || 0)}</strong> unanswered
            ${auto ? `<br><strong>This attempt was submitted automatically${autoSubmittedByTimeout ? ' — you did not return to fullscreen in time' : ''}.</strong>` : ''}`;
        document.getElementById('resultModal').classList.add('active');

    } catch (err) {
        console.error('Submission error:', err);
        showToast('Submission failed: ' + err.message);
        isSubmitting = false;
        if (btn) { btn.disabled = false; btn.innerText = 'Submit final test'; }
        if (Number(err.lockSeconds) > 0) {
            submitUnlockAt = Date.now() + Number(err.lockSeconds) * 1000;
        }
        updateSubmitLock();
        // Keep the clock running so a retry is still possible before the deadline.
        if (deadline > Date.now()) startTimer();
    }
}

// ---------- Small helpers ----------
function openLightbox(src) {
    document.getElementById('lightboxImg').src = src;
    document.getElementById('imageLightbox').classList.add('show');
}

function closeLightbox() {
    document.getElementById('imageLightbox').classList.remove('show');
}

function formatScore(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

function showToast(message) {
    let toast = document.getElementById('arenaToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'arenaToast';
        toast.className = 'arena-toast';
        document.body.appendChild(toast);
    }
    toast.innerText = message;
    setTimeout(() => toast.remove(), 5000);
}

// Keyboard shortcuts mirror the real GATE interface.
document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowRight' && currentIndex < flatQuestions.length - 1) renderQuestion(currentIndex + 1);
    if (e.key === 'ArrowLeft' && currentIndex > 0) renderQuestion(currentIndex - 1);
    if (e.key === 'Escape') closeLightbox();
    const q = flatQuestions[currentIndex];
    if (q && q.question_type === 'MCQ' && /^[a-dA-D]$/.test(e.key)) {
        selectOption(q.id, e.key.toUpperCase());
    }
});
