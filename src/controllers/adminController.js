const getPool = require('../config/db');
const { examServes, departmentsOf } = require('../utils/departments');
const { envAdminEmails } = require('../middlewares/adminMiddleware');

// ─── Department scoping ──────────────────────────────────────────────────────

/**
 * The console serves two roles off the same queries. `req.access` (set by
 * consoleProtect) says which: an admin sees everything; a head of department
 * sees only the students whose roster discipline — or, for a dual major, second
 * discipline — is one of their departments, and only their departments' mock
 * tests.
 *
 * Every query that touches student or test data runs through the helpers
 * below. For an admin they all return a no-op condition, so admin results are
 * exactly what they were before HODs existed.
 *
 * The allow list is the source of truth for a student's department: that is the
 * value an admin edits, whereas Students.discipline is copied once at first
 * sign-in and never refreshed.
 */

const ALL = { sql: '1 = 1', params: [] };
const NONE = { sql: '1 = 0', params: [] };

// Filters an allowed_students alias.
function rosterScope(req, alias = 'al') {
    if (req.access.role === 'admin') return ALL;
    return {
        sql: `(${alias}.discipline IN (?) OR ${alias}.secondary_discipline IN (?))`,
        params: [req.access.departments, req.access.departments]
    };
}

// Filters any column holding a Students.id — the owner of an attempt, a legacy
// result or a violation.
function studentScope(req, column) {
    if (req.access.role === 'admin') return ALL;
    return {
        sql: `${column} IN (SELECT sc_s.id FROM Students sc_s
                              JOIN allowed_students sc_al ON LOWER(sc_al.email) = LOWER(sc_s.email)
                             WHERE sc_al.discipline IN (?) OR sc_al.secondary_discipline IN (?))`,
        params: [req.access.departments, req.access.departments]
    };
}

// Filters any column holding a Mock_Exams.id to the caller's departments' tests.
function examScope(req, column) {
    if (req.access.role === 'admin') return ALL;
    return req.access.examIds.length
        ? { sql: `${column} IN (?)`, params: [req.access.examIds] }
        : NONE;
}

// Legacy fixed tests the console may show: the ones not hidden (Tests.is_hidden
// keeps a test's data but takes it off every screen).
const VISIBLE_LEGACY_TESTS = 'SELECT vis_t.id FROM Tests vis_t WHERE vis_t.is_hidden = 0';

// Filters any column holding a Tests.id. Legacy fixed tests belong to no
// department, so they are an admin-only view, and hidden ones are left out.
function legacyScope(req, column) {
    if (req.access.role !== 'admin') return NONE;
    return { sql: `${column} IN (${VISIBLE_LEGACY_TESTS})`, params: [] };
}

// Filters a Test_Violations alias to violations raised during the caller's
// tests. A legacy violation has no attempt_id, so a HOD sees none of those;
// an admin sees every one except those of a hidden legacy test.
function violationScope(req, alias = 'v') {
    if (req.access.role === 'admin') {
        return {
            sql: `(${alias}.test_id IS NULL OR ${alias}.test_id IN (${VISIBLE_LEGACY_TESTS}))`,
            params: []
        };
    }
    const exams = examScope(req, 'vs_a.exam_id');
    return {
        sql: `${alias}.attempt_id IN (SELECT vs_a.id FROM Exam_Attempts vs_a WHERE ${exams.sql})`,
        params: exams.params
    };
}

// The department a HOD may write for a student: their own spelling of it,
// matched case-insensitively, or null when it is not one of theirs. Admins may
// write any value.
function ownDepartment(req, value) {
    if (req.access.role === 'admin') return value;
    const want = String(value || '').trim().toLowerCase();
    return req.access.departments.find(d => d.trim().toLowerCase() === want) || null;
}

// A HOD may write a student only while one of the student's departments — the
// discipline, or a dual major's second one — is theirs. Matching values are
// rewritten to the HOD's own spelling. Admins may write anything.
function ownStudent(req, values) {
    if (req.access.role === 'admin') return true;
    const primary = ownDepartment(req, values.discipline);
    const secondary = values.secondary_discipline && ownDepartment(req, values.secondary_discipline);
    if (primary) values.discipline = primary;
    if (secondary) values.secondary_discipline = secondary;
    return Boolean(primary || secondary);
}

function notYourDepartment(req) {
    return `You can only manage students in your own department (${req.access.departments.join(', ')}).`;
}

// ─── Who is signed in ────────────────────────────────────────────────────────

exports.getMe = async (req, res) => {
    // The console calls /me every time it opens, so this is when an admin added
    // from the console was last seen there. Failing to record it is not fatal.
    if (req.access.source === 'db') {
        try {
            const pool = await getPool;
            await pool.query('UPDATE console_admins SET last_login_at = NOW() WHERE id = ?', [req.access.adminId]);
        } catch (error) {
            console.error('Admin last-seen update error:', error);
        }
    }
    res.json({
        role: req.access.role,
        admin_source: req.access.source || null,
        email: req.user.email,
        name: req.access.name || null,
        departments: req.access.departments,
        // A HOD who is not also a student has no Students row, so the student
        // portal has nothing to show them.
        has_student_account: Boolean(req.user.id)
    });
};

// ─── Overview ────────────────────────────────────────────────────────────────

exports.getOverview = async (req, res) => {
    try {
        const pool = await getPool;

        // Each query is limited to the caller's students and tests (a no-op for
        // admins).
        const scopeStudent = studentScope(req, 's.id');
        const scopeViolation = studentScope(req, 'v.student_id');
        const scopeViolationTest = violationScope(req, 'v');
        const scopeResult = studentScope(req, 'r.student_id');
        const scopeAttempt = studentScope(req, 'a.student_id');
        const scopeLegacy = legacyScope(req, 't.id');
        const scopeLegacyResult = legacyScope(req, 'r.test_id');
        const scopeExam = examScope(req, 'e.id');
        const scopeAttemptExam = examScope(req, 'a.exam_id');

        const [[{ total_students }]] = await pool.query(
            `SELECT COUNT(*) AS total_students FROM Students s WHERE ${scopeStudent.sql}`,
            scopeStudent.params
        );
        const [[{ total_violations }]] = await pool.query(
            `SELECT COUNT(*) AS total_violations FROM Test_Violations v
              WHERE ${scopeViolation.sql} AND ${scopeViolationTest.sql}`,
            [...scopeViolation.params, ...scopeViolationTest.params]
        );

        // Two kinds of test coexist: legacy fixed papers (Tests/Test_Results) and
        // randomised mock exams (Mock_Exams/Exam_Attempts). Every figure below
        // covers both so the console never under-reports activity.
        const [[{ total_tests }]] = await pool.query(
            `SELECT (SELECT COUNT(*) FROM Tests t WHERE ${scopeLegacy.sql})
                  + (SELECT COUNT(*) FROM Mock_Exams e WHERE e.is_active = 1 AND ${scopeExam.sql}) AS total_tests`,
            scopeExam.params
        );

        const [[scoreStats]] = await pool.query(`
            SELECT COUNT(*) AS total_attempts,
                   ROUND(AVG(score), 2) AS avg_score,
                   MAX(score) AS max_score,
                   MIN(score) AS min_score
            FROM (
                SELECT r.score FROM Test_Results r WHERE ${scopeLegacyResult.sql} AND ${scopeResult.sql}
                UNION ALL
                SELECT a.score FROM Exam_Attempts a
                 WHERE a.status = 'submitted' AND ${scopeAttempt.sql} AND ${scopeAttemptExam.sql}
            ) AS all_scores
        `, [...scopeResult.params, ...scopeAttempt.params, ...scopeAttemptExam.params]);
        const { total_attempts, avg_score, max_score, min_score } = scoreStats;

        // Attempts per test for chart data
        const [attemptsPerTest] = await pool.query(`
            SELECT t.title, COUNT(r.id) AS attempt_count, ROUND(AVG(r.score), 2) AS avg_score
            FROM Tests t
            LEFT JOIN Test_Results r ON t.id = r.test_id AND ${scopeResult.sql}
            WHERE ${scopeLegacy.sql}
            GROUP BY t.id, t.title

            UNION ALL

            SELECT e.title, COUNT(a.id) AS attempt_count, ROUND(AVG(a.score), 2) AS avg_score
            FROM Mock_Exams e
            LEFT JOIN Exam_Attempts a ON a.exam_id = e.id AND a.status = 'submitted' AND ${scopeAttempt.sql}
            WHERE e.is_active = 1 AND ${scopeExam.sql}
            GROUP BY e.id, e.title

            ORDER BY attempt_count DESC
        `, [...scopeResult.params, ...scopeAttempt.params, ...scopeExam.params]);

        // Recent 10 attempts across both kinds
        const [recentAttempts] = await pool.query(`
            SELECT * FROM (
                SELECT r.id, 'legacy' AS kind, s.name AS student_name, s.roll_number,
                       t.title AS test_title, r.score, r.created_at
                FROM Test_Results r
                JOIN Students s ON r.student_id = s.id
                JOIN Tests t ON r.test_id = t.id
                WHERE ${scopeLegacy.sql} AND ${scopeResult.sql}

                UNION ALL

                SELECT a.id, 'mock' AS kind, s.name AS student_name, s.roll_number,
                       e.title AS test_title, a.score, a.submitted_at AS created_at
                FROM Exam_Attempts a
                JOIN Students s ON a.student_id = s.id
                JOIN Mock_Exams e ON a.exam_id = e.id
                WHERE a.status = 'submitted' AND ${scopeAttempt.sql} AND ${scopeAttemptExam.sql}
            ) AS recent
            ORDER BY created_at DESC
            LIMIT 10
        `, [...scopeResult.params, ...scopeAttempt.params, ...scopeAttemptExam.params]);

        res.json({
            stats: {
                total_students,
                total_tests,
                total_attempts,
                avg_score: avg_score || 0,
                max_score: max_score || 0,
                min_score: min_score || 0,
                total_violations
            },
            attemptsPerTest,
            recentAttempts
        });
    } catch (error) {
        console.error('Admin Overview Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Students ─────────────────────────────────────────────────────────────────

/**
 * The compliance query, shared by the on-screen roster and every export so the
 * two can never disagree.
 *
 * It is deliberately ROSTER-FIRST: it starts from `allowed_students`, not from
 * `Students`. `Students` only holds people who have signed in at least once, so
 * anchoring on it hides precisely the group an admin is chasing — the students
 * who have never shown up at all.
 *
 * Exam and date filters are applied to the LEFT JOIN, not to WHERE. In WHERE
 * they would discard every student with no matching attempt, which again is the
 * exact population the report exists to surface.
 *
 * `scope` is the caller's rosterScope() and `exams` their examScope() on
 * a.exam_id; both are required so that no caller can forget to limit a HOD to
 * their own department's students and tests.
 */
function buildRosterQuery(q, { scope, exams, ignoreStatus = false }) {
    const where = ['al.is_active = TRUE', scope.sql];
    const whereParams = [...scope.params];

    if (q.search) {
        where.push('(al.name LIKE ? OR al.email LIKE ? OR al.roll_number LIKE ?)');
        const like = `%${q.search}%`;
        whereParams.push(like, like, like);
    }
    if (q.programme) { where.push('al.programme = ?'); whereParams.push(q.programme); }
    if (q.discipline) {
        where.push('(al.discipline = ? OR al.secondary_discipline = ?)');
        whereParams.push(q.discipline, q.discipline);
    }

    // ── Which attempts count towards the numbers ──────────────────────────
    const joinCond = ["a.status = 'submitted'", exams.sql];
    const joinParams = [...exams.params];
    if (q.exam_id) { joinCond.push('a.exam_id = ?'); joinParams.push(parseInt(q.exam_id, 10)); }
    if (q.from) { joinCond.push('a.submitted_at >= ?'); joinParams.push(`${q.from} 00:00:00`); }
    if (q.to) { joinCond.push('a.submitted_at <= ?'); joinParams.push(`${q.to} 23:59:59`); }

    // ── Post-aggregation filters ──────────────────────────────────────────
    const having = [];
    const havingParams = [];

    if (!ignoreStatus) {
        const target = parseInt(q.target, 10) || 1;
        switch (q.status) {
            case 'never_logged_in':
                having.push('student_id IS NULL'); break;
            case 'registered_no_attempt':
                having.push('student_id IS NOT NULL AND attempts = 0'); break;
            case 'not_attempted':
                having.push('attempts = 0'); break;
            case 'attempted':
                having.push('attempts > 0'); break;
            case 'below_target':
                having.push('attempts < ?'); havingParams.push(target); break;
            case 'met_target':
                having.push('attempts >= ?'); havingParams.push(target); break;
            default: break;
        }
        if (q.min_attempts) { having.push('attempts >= ?'); havingParams.push(parseInt(q.min_attempts, 10)); }
        if (q.max_attempts) { having.push('attempts <= ?'); havingParams.push(parseInt(q.max_attempts, 10)); }
        if (q.min_pct) { having.push('best_pct >= ?'); havingParams.push(parseFloat(q.min_pct)); }
        if (q.max_pct) { having.push('best_pct <= ?'); havingParams.push(parseFloat(q.max_pct)); }
    }

    const sql = `
        SELECT al.roll_number, al.name, al.email, al.programme, al.discipline,
               al.secondary_discipline,
               s.id            AS student_id,
               s.created_at    AS registered_at,
               COUNT(a.id)                  AS attempts,
               COUNT(DISTINCT a.exam_id)    AS exams_attempted,
               MAX(a.score)                 AS best_score,
               ROUND(AVG(a.score), 2)       AS avg_score,
               ROUND(MAX(a.score / NULLIF(a.max_score, 0)) * 100, 1) AS best_pct,
               ROUND(AVG(a.score / NULLIF(a.max_score, 0)) * 100, 1) AS avg_pct,
               MAX(a.submitted_at)          AS last_attempt_at,
               COALESCE(SUM(a.violation_count), 0) AS violations
        FROM allowed_students al
        LEFT JOIN Students s ON LOWER(s.email) = LOWER(al.email)
        LEFT JOIN Exam_Attempts a ON a.student_id = s.id AND ${joinCond.join(' AND ')}
        WHERE ${where.join(' AND ')}
        GROUP BY al.id, al.roll_number, al.name, al.email, al.programme,
                 al.discipline, al.secondary_discipline, s.id, s.created_at
        ${having.length ? 'HAVING ' + having.join(' AND ') : ''}
    `;

    // Placeholder order must follow the SQL text: JOIN, then WHERE, then HAVING.
    return { sql, params: [...joinParams, ...whereParams, ...havingParams] };
}

// Whitelisted so the sort key can never reach SQL as raw input.
const ROSTER_SORTS = {
    attempts_asc:  'attempts ASC, name ASC',
    attempts_desc: 'attempts DESC, name ASC',
    name_asc:      'name ASC',
    roll_asc:      'roll_number ASC',
    best_desc:     'best_pct DESC, name ASC',
    best_asc:      'best_pct IS NULL, best_pct ASC, name ASC',
    last_desc:     'last_attempt_at IS NULL, last_attempt_at DESC',
    last_asc:      'last_attempt_at IS NULL, last_attempt_at ASC'
};

exports.getStudents = async (req, res) => {
    try {
        const pool = await getPool;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));
        const offset = (page - 1) * limit;
        const target = parseInt(req.query.target, 10) || 1;

        const scope = rosterScope(req);
        const exams = examScope(req, 'a.exam_id');
        const { sql, params } = buildRosterQuery(req.query, { scope, exams });

        const [[{ total }]] = await pool.query(
            `SELECT COUNT(*) AS total FROM (${sql}) AS r`, params
        );

        const orderBy = ROSTER_SORTS[req.query.sort] || ROSTER_SORTS.attempts_asc;
        const [students] = await pool.query(
            `SELECT * FROM (${sql}) AS r ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        // The summary ignores the status filter so the cards always show the full
        // breakdown of the current search, not just the slice being viewed.
        const base = buildRosterQuery(req.query, { scope, exams, ignoreStatus: true });
        const [[summary]] = await pool.query(`
            SELECT COUNT(*)                                  AS roster,
                   SUM(student_id IS NULL)                   AS never_logged_in,
                   SUM(attempts = 0)                         AS not_attempted,
                   SUM(attempts > 0)                         AS attempted,
                   SUM(attempts >= ?)                        AS met_target,
                   ROUND(AVG(best_pct), 1)                   AS avg_best_pct,
                   COALESCE(SUM(attempts), 0)                AS total_attempts
            FROM (${base.sql}) AS r
        `, [target, ...base.params]);

        res.json({ total, page, limit, students, summary, target });
    } catch (error) {
        console.error('Admin Roster Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Per-exam coverage: who has sat each mock, and who still has not ─────────

// Shared by the coverage screen and its export. The exams are limited to the
// caller's tests, and both the eligible headcount and the attempts to their
// students.
async function queryExamCoverage(pool, req) {
    const scopeRoster = rosterScope(req, 'al');
    const scopeAttempt = studentScope(req, 'a.student_id');
    const scopeExam = examScope(req, 'e.id');
    const [exams] = await pool.query(`
        SELECT e.id, e.code, e.title, e.department, e.disciplines,
               e.duration_minutes, e.total_questions,
               COUNT(DISTINCT a.student_id) AS students_attempted,
               COUNT(a.id)                  AS attempts,
               ROUND(AVG(a.score / NULLIF(a.max_score, 0)) * 100, 1) AS avg_pct,
               MAX(a.submitted_at)          AS last_attempt_at
        FROM Mock_Exams e
        LEFT JOIN Exam_Attempts a
               ON a.exam_id = e.id AND a.status = 'submitted' AND ${scopeAttempt.sql}
        WHERE e.is_active = 1 AND e.kind = 'department' AND ${scopeExam.sql}
        GROUP BY e.id
        ORDER BY e.title
    `, [...scopeAttempt.params, ...scopeExam.params]);

    // Eligible = the students this exam is offered to. The roster spells
    // disciplines out in full while exams carry codes, so the match is made in
    // departments.js rather than in SQL.
    const [groups] = await pool.query(`
        SELECT al.discipline, al.secondary_discipline, COUNT(*) AS n
          FROM allowed_students al
         WHERE al.is_active = TRUE AND ${scopeRoster.sql}
         GROUP BY al.discipline, al.secondary_discipline
    `, scopeRoster.params);

    for (const e of exams) {
        e.eligible = groups
            .filter(g => examServes(e, departmentsOf(g)))
            .reduce((sum, g) => sum + Number(g.n), 0);
    }
    return exams;
}

exports.getExamCoverage = async (req, res) => {
    try {
        const pool = await getPool;
        const exams = await queryExamCoverage(pool, req);
        res.json({ exams });
    } catch (error) {
        console.error('Admin Exam Coverage Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Values for the roster filter dropdowns ─────────────────────────────────

exports.getFilterOptions = async (req, res) => {
    try {
        const pool = await getPool;
        const scope = rosterScope(req, 'al');
        const [programmes] = await pool.query(
            `SELECT al.programme AS value, COUNT(*) AS count FROM allowed_students al
              WHERE al.is_active = TRUE AND al.programme IS NOT NULL AND al.programme <> ''
                AND ${scope.sql}
              GROUP BY al.programme ORDER BY al.programme`,
            scope.params
        );
        const [disciplines] = await pool.query(
            `SELECT al.discipline AS value, COUNT(*) AS count FROM allowed_students al
              WHERE al.is_active = TRUE AND al.discipline IS NOT NULL AND al.discipline <> ''
                AND ${scope.sql}
              GROUP BY al.discipline ORDER BY al.discipline`,
            scope.params
        );
        const scopeExam = examScope(req, 'id');
        const [exams] = await pool.query(
            `SELECT id, title FROM Mock_Exams WHERE is_active = 1 AND ${scopeExam.sql} ORDER BY title`,
            scopeExam.params
        );
        res.json({ programmes, disciplines, exams });
    } catch (error) {
        console.error('Admin Filter Options Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Allow list: the roster that decides who may sign in at all ─────────────

/**
 * Sign-in is gated on `allowed_students`, so this is the only place a new
 * student can be let into the portal. Everything below writes to that table.
 */

const ALLOWLIST_FIELDS = [
    { key: 'roll_number', label: 'Roll number', max: 50 },
    { key: 'name',        label: 'Name',        max: 255 },
    { key: 'email',       label: 'Email',       max: 255 },
    { key: 'programme',   label: 'Programme',   max: 100 },
    { key: 'discipline',  label: 'Discipline',  max: 100 }
];

/**
 * Trims and validates one allow-list payload.
 * Returns { values } on success or { error } with the first problem found.
 */
function parseAllowedStudent(body = {}) {
    const values = {};
    for (const f of ALLOWLIST_FIELDS) {
        const raw = body[f.key];
        const val = raw === undefined || raw === null ? '' : String(raw).trim();
        if (!val) return { error: `${f.label} is required.` };
        if (val.length > f.max) return { error: `${f.label} must be ${f.max} characters or fewer.` };
        values[f.key] = val;
    }
    // Emails are matched against the signed-in identity case-insensitively
    // elsewhere, so fold them here and let the unique index do the same job.
    values.email = values.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
        return { error: 'Email does not look like a valid address.' };
    }

    // Optional: a dual-major student's second department. Blank, or the same
    // as the first, means there is none.
    const second = body.secondary_discipline === undefined || body.secondary_discipline === null
        ? '' : String(body.secondary_discipline).trim();
    if (second.length > 100) return { error: 'Second major must be 100 characters or fewer.' };
    values.secondary_discipline =
        second && second.toLowerCase() !== values.discipline.toLowerCase() ? second : null;

    return { values };
}

// The unique indexes are the real duplicate check; translate MySQL's error
// rather than pre-querying, which would still race.
function duplicateField(error) {
    if (error.code !== 'ER_DUP_ENTRY') return null;
    return /email/i.test(error.sqlMessage || '') ? 'email' : 'roll number';
}

function allowlistWhere(q, { scope, ignoreStatus = false }) {
    const where = [scope.sql];
    const params = [...scope.params];
    if (q.search) {
        where.push('(al.name LIKE ? OR al.email LIKE ? OR al.roll_number LIKE ?)');
        const like = `%${q.search}%`;
        params.push(like, like, like);
    }
    if (q.programme) { where.push('al.programme = ?'); params.push(q.programme); }
    if (q.discipline) {
        where.push('(al.discipline = ? OR al.secondary_discipline = ?)');
        params.push(q.discipline, q.discipline);
    }
    if (!ignoreStatus) {
        if (q.status === 'active') where.push('al.is_active = TRUE');
        if (q.status === 'inactive') where.push('al.is_active = FALSE');
    }
    return { clause: where.join(' AND '), params };
}

exports.getAllowlist = async (req, res) => {
    try {
        const pool = await getPool;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));
        const offset = (page - 1) * limit;

        const scope = rosterScope(req, 'al');
        const { clause, params } = allowlistWhere(req.query, { scope });

        const [[{ total }]] = await pool.query(
            `SELECT COUNT(*) AS total FROM allowed_students al WHERE ${clause}`, params
        );

        // `has_account` tells the admin whether the invite has been taken up —
        // a roster row with no Students match has never signed in.
        const [students] = await pool.query(
            `SELECT al.id, al.roll_number, al.name, al.email, al.programme,
                    al.discipline, al.secondary_discipline, al.is_active, al.created_at,
                    s.id IS NOT NULL AS has_account
               FROM allowed_students al
               LEFT JOIN Students s ON LOWER(s.email) = LOWER(al.email)
              WHERE ${clause}
              ORDER BY al.created_at DESC, al.id DESC
              LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        // Counts ignore the status filter so the cards keep showing the whole
        // picture while the table is narrowed to one status.
        const base = allowlistWhere(req.query, { scope, ignoreStatus: true });
        const [[summary]] = await pool.query(
            `SELECT COUNT(*) AS total,
                    COALESCE(SUM(al.is_active = TRUE), 0)  AS active,
                    COALESCE(SUM(al.is_active = FALSE), 0) AS inactive,
                    COALESCE(SUM(s.id IS NOT NULL), 0)     AS signed_in
               FROM allowed_students al
               LEFT JOIN Students s ON LOWER(s.email) = LOWER(al.email)
              WHERE ${base.clause}`,
            base.params
        );

        res.json({ total, page, limit, students, summary });
    } catch (error) {
        console.error('Admin Allowlist Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.createAllowedStudent = async (req, res) => {
    try {
        const { values, error } = parseAllowedStudent(req.body);
        if (error) return res.status(400).json({ message: error });

        if (!ownStudent(req, values)) return res.status(403).json({ message: notYourDepartment(req) });

        const pool = await getPool;
        const [result] = await pool.query(
            `INSERT INTO allowed_students
                (roll_number, name, email, programme, discipline, secondary_discipline, is_active)
             VALUES (?, ?, ?, ?, ?, ?, TRUE)`,
            [values.roll_number, values.name, values.email, values.programme,
             values.discipline, values.secondary_discipline]
        );

        const [[student]] = await pool.query(
            'SELECT * FROM allowed_students WHERE id = ?', [result.insertId]
        );
        res.status(201).json({ message: `${values.name} added to the allow list.`, student });
    } catch (error) {
        const dup = duplicateField(error);
        if (dup) return res.status(409).json({ message: `That ${dup} is already on the allow list.` });
        console.error('Admin Allowlist Create Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.updateAllowedStudent = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid student id.' });

        const pool = await getPool;
        // Outside a HOD's department reads as "not found", not "forbidden", so
        // the console never confirms that another department's row exists.
        const scope = rosterScope(req, 'al');
        const [[existing]] = await pool.query(
            `SELECT * FROM allowed_students al WHERE al.id = ? AND ${scope.sql}`,
            [id, ...scope.params]
        );
        if (!existing) return res.status(404).json({ message: 'Allow-list entry not found.' });

        // A status toggle posts only `is_active`, so fall back to the stored
        // values rather than making it round-trip the whole record.
        const merged = {};
        for (const key of [...ALLOWLIST_FIELDS.map(f => f.key), 'secondary_discipline']) {
            merged[key] = req.body[key] === undefined ? existing[key] : req.body[key];
        }
        const { values, error } = parseAllowedStudent(merged);
        if (error) return res.status(400).json({ message: error });

        // A HOD can edit their own students but not move one out of their
        // department(s) entirely.
        if (!ownStudent(req, values)) return res.status(403).json({ message: notYourDepartment(req) });

        // `is_active` may arrive as a JSON boolean from the console or as a
        // string from a hand-rolled request; treat both the same way.
        const falsey = [false, 0, '0', 'false', ''];
        const isActive = req.body.is_active === undefined
            ? Boolean(existing.is_active)
            : !falsey.includes(req.body.is_active);

        await pool.query(
            `UPDATE allowed_students
                SET roll_number = ?, name = ?, email = ?, programme = ?,
                    discipline = ?, secondary_discipline = ?, is_active = ?
              WHERE id = ?`,
            [values.roll_number, values.name, values.email, values.programme,
             values.discipline, values.secondary_discipline, isActive, id]
        );

        const [[student]] = await pool.query(
            'SELECT * FROM allowed_students WHERE id = ?', [id]
        );
        res.json({ message: 'Allow-list entry updated.', student });
    } catch (error) {
        const dup = duplicateField(error);
        if (dup) return res.status(409).json({ message: `That ${dup} is already on the allow list.` });
        console.error('Admin Allowlist Update Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

/**
 * Removes the roster row only. Any Students row, attempts and results the
 * person already has are left untouched — they simply lose access.
 */
exports.deleteAllowedStudent = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid student id.' });

        const pool = await getPool;
        const scope = rosterScope(req, 'allowed_students');
        const [result] = await pool.query(
            `DELETE FROM allowed_students WHERE id = ? AND ${scope.sql}`,
            [id, ...scope.params]
        );
        if (!result.affectedRows) return res.status(404).json({ message: 'Allow-list entry not found.' });

        res.json({ message: 'Removed from the allow list.' });
    } catch (error) {
        console.error('Admin Allowlist Delete Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Departments and their heads (admin only) ───────────────────────────────

/**
 * A department is a discipline value on the allow list. That is what a HOD's
 * console is scoped by, so the list here is built from the roster itself, plus
 * any department that still has a head after its last student was removed. A
 * dual major counts towards both of their departments.
 */
exports.getDepartments = async (req, res) => {
    try {
        const pool = await getPool;
        const [departments] = await pool.query(`
            SELECT d.department,
                   COUNT(al.id)                           AS students,
                   COALESCE(SUM(al.is_active = TRUE), 0)  AS active_students
              FROM (SELECT discipline AS department FROM allowed_students
                     WHERE discipline IS NOT NULL AND discipline <> ''
                    UNION
                    SELECT secondary_discipline FROM allowed_students
                     WHERE secondary_discipline IS NOT NULL AND secondary_discipline <> ''
                    UNION
                    SELECT department FROM department_heads) AS d
              LEFT JOIN allowed_students al
                     ON al.discipline = d.department OR al.secondary_discipline = d.department
             GROUP BY d.department
             ORDER BY d.department
        `);
        const [heads] = await pool.query(`
            SELECT id, name, email, department, is_active, last_login_at, created_at
              FROM department_heads
             ORDER BY name
        `);

        // Match case-insensitively, the same way MySQL compared them above.
        const key = v => String(v || '').trim().toLowerCase();
        for (const d of departments) {
            d.heads = heads.filter(h => key(h.department) === key(d.department));
        }

        res.json({ departments });
    } catch (error) {
        console.error('Admin Departments Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

const HOD_FIELDS = [
    { key: 'name',       label: 'Name',       max: 255 },
    { key: 'email',      label: 'Email',      max: 255 },
    { key: 'department', label: 'Department', max: 100 }
];

function parseHod(body = {}) {
    const values = {};
    for (const f of HOD_FIELDS) {
        const raw = body[f.key];
        const val = raw === undefined || raw === null ? '' : String(raw).trim();
        if (!val) return { error: `${f.label} is required.` };
        if (val.length > f.max) return { error: `${f.label} must be ${f.max} characters or fewer.` };
        values[f.key] = val;
    }
    values.email = values.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
        return { error: 'Email does not look like a valid address.' };
    }
    // Sign-in accepts @iitgn.ac.in Google accounts only, so any other address
    // could be saved here but never used.
    if (!values.email.endsWith('@iitgn.ac.in')) {
        return { error: 'HODs sign in with Google, so the email must be an @iitgn.ac.in address.' };
    }
    return { values };
}

/**
 * The roster's own spelling of a department, or null if no student carries it.
 * Guards against a typo creating a HOD whose console would be silently empty.
 */
async function rosterDepartment(pool, value) {
    const [[row]] = await pool.query(
        `SELECT discipline AS department FROM allowed_students WHERE discipline = ?
         UNION
         SELECT secondary_discipline FROM allowed_students WHERE secondary_discipline = ?
         LIMIT 1`, [value, value]
    );
    return row ? row.department : null;
}

function duplicateHod(error, values) {
    if (error.code !== 'ER_DUP_ENTRY') return null;
    return `${values.email} is already a head of ${values.department}.`;
}

exports.createHod = async (req, res) => {
    let values;
    try {
        let error;
        ({ values, error } = parseHod(req.body));
        if (error) return res.status(400).json({ message: error });

        const pool = await getPool;
        const department = await rosterDepartment(pool, values.department);
        if (!department) {
            return res.status(400).json({ message: `No student on the allow list has the discipline "${values.department}".` });
        }
        values.department = department;

        const [result] = await pool.query(
            `INSERT INTO department_heads (name, email, department, is_active)
             VALUES (?, ?, ?, TRUE)`,
            [values.name, values.email, values.department]
        );
        const [[hod]] = await pool.query('SELECT * FROM department_heads WHERE id = ?', [result.insertId]);
        res.status(201).json({ message: `${values.name} is now a head of ${values.department}.`, hod });
    } catch (error) {
        const dup = values && duplicateHod(error, values);
        if (dup) return res.status(409).json({ message: dup });
        console.error('Admin HOD Create Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.updateHod = async (req, res) => {
    let values;
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid HOD id.' });

        const pool = await getPool;
        const [[existing]] = await pool.query('SELECT * FROM department_heads WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ message: 'HOD not found.' });

        // A status toggle posts only `is_active`, as on the allow list.
        const merged = {};
        for (const f of HOD_FIELDS) {
            merged[f.key] = req.body[f.key] === undefined ? existing[f.key] : req.body[f.key];
        }
        let error;
        ({ values, error } = parseHod(merged));
        if (error) return res.status(400).json({ message: error });

        // Only a changed department needs to exist on the roster; an unchanged
        // one may have lost its last student since the HOD was added.
        if (values.department.toLowerCase() !== String(existing.department).toLowerCase()) {
            const department = await rosterDepartment(pool, values.department);
            if (!department) {
                return res.status(400).json({ message: `No student on the allow list has the discipline "${values.department}".` });
            }
            values.department = department;
        } else {
            values.department = existing.department;
        }

        const falsey = [false, 0, '0', 'false', ''];
        const isActive = req.body.is_active === undefined
            ? Boolean(existing.is_active)
            : !falsey.includes(req.body.is_active);

        await pool.query(
            `UPDATE department_heads
                SET name = ?, email = ?, department = ?, is_active = ?
              WHERE id = ?`,
            [values.name, values.email, values.department, isActive, id]
        );
        const [[hod]] = await pool.query('SELECT * FROM department_heads WHERE id = ?', [id]);
        res.json({ message: 'HOD updated.', hod });
    } catch (error) {
        const dup = values && duplicateHod(error, values);
        if (dup) return res.status(409).json({ message: dup });
        console.error('Admin HOD Update Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.deleteHod = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid HOD id.' });

        const pool = await getPool;
        const [result] = await pool.query('DELETE FROM department_heads WHERE id = ?', [id]);
        if (!result.affectedRows) return res.status(404).json({ message: 'HOD not found.' });

        res.json({ message: 'HOD removed.' });
    } catch (error) {
        console.error('Admin HOD Delete Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Console admins (admin only) ────────────────────────────────────────────

/**
 * Two kinds of admin are listed:
 *   - `config`: the ADMIN_EMAILS addresses from .env. Read-only here; they can
 *     only be changed on the server. They guarantee someone can always get in.
 *   - `admins`: the console_admins rows, which any admin can add, edit,
 *     suspend and remove. An address already in ADMIN_EMAILS cannot be added.
 */
exports.getAdmins = async (req, res) => {
    try {
        const pool = await getPool;
        const [admins] = await pool.query(`
            SELECT id, name, email, is_active, added_by, last_login_at, created_at
              FROM console_admins
             ORDER BY name
        `);
        res.json({
            me: String(req.user.email || '').toLowerCase(),
            config: envAdminEmails(),
            admins
        });
    } catch (error) {
        console.error('Admin List Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

function parseAdmin(body = {}) {
    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!name) return { error: 'Name is required.' };
    if (name.length > 255) return { error: 'Name must be 255 characters or fewer.' };
    if (!email) return { error: 'Email is required.' };
    if (email.length > 255) return { error: 'Email must be 255 characters or fewer.' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { error: 'Email does not look like a valid address.' };
    }
    // Sign-in accepts @iitgn.ac.in Google accounts only, so any other address
    // could be saved here but never used.
    if (!email.endsWith('@iitgn.ac.in')) {
        return { error: 'Admins sign in with Google, so the email must be an @iitgn.ac.in address.' };
    }
    if (envAdminEmails().includes(email)) {
        return { error: `${email} is already an admin through the server configuration (ADMIN_EMAILS).` };
    }
    return { values: { name, email } };
}

function isSelf(req, email) {
    return String(email || '').toLowerCase() === String(req.user.email || '').toLowerCase();
}

exports.createAdmin = async (req, res) => {
    let values;
    try {
        let error;
        ({ values, error } = parseAdmin(req.body));
        if (error) return res.status(400).json({ message: error });

        const pool = await getPool;
        const [result] = await pool.query(
            `INSERT INTO console_admins (name, email, is_active, added_by) VALUES (?, ?, TRUE, ?)`,
            [values.name, values.email, String(req.user.email || '').toLowerCase() || null]
        );
        const [[admin]] = await pool.query('SELECT * FROM console_admins WHERE id = ?', [result.insertId]);
        res.status(201).json({ message: `${values.name} is now an admin.`, admin });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY' && values) {
            return res.status(409).json({ message: `${values.email} is already on the admin list.` });
        }
        console.error('Admin Create Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.updateAdmin = async (req, res) => {
    let values;
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid admin id.' });

        const pool = await getPool;
        const [[existing]] = await pool.query('SELECT * FROM console_admins WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ message: 'Admin not found.' });

        // A status toggle posts only `is_active`, as on the HOD list.
        let error;
        ({ values, error } = parseAdmin({
            name: req.body.name === undefined ? existing.name : req.body.name,
            email: req.body.email === undefined ? existing.email : req.body.email
        }));
        if (error) return res.status(400).json({ message: error });

        const falsey = [false, 0, '0', 'false', ''];
        const isActive = req.body.is_active === undefined
            ? Boolean(existing.is_active)
            : !falsey.includes(req.body.is_active);

        // Guard against locking yourself out: you cannot suspend yourself or
        // move your own admin access to another address.
        if (isSelf(req, existing.email)) {
            if (!isActive) {
                return res.status(400).json({ message: 'You cannot suspend your own admin access.' });
            }
            if (values.email !== existing.email.toLowerCase()) {
                return res.status(400).json({ message: 'You cannot change the email of your own admin account.' });
            }
        }

        await pool.query(
            'UPDATE console_admins SET name = ?, email = ?, is_active = ? WHERE id = ?',
            [values.name, values.email, isActive, id]
        );
        const [[admin]] = await pool.query('SELECT * FROM console_admins WHERE id = ?', [id]);
        res.json({ message: 'Admin updated.', admin });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY' && values) {
            return res.status(409).json({ message: `${values.email} is already on the admin list.` });
        }
        console.error('Admin Update Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.deleteAdmin = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ message: 'Invalid admin id.' });

        const pool = await getPool;
        const [[existing]] = await pool.query('SELECT email FROM console_admins WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ message: 'Admin not found.' });
        if (isSelf(req, existing.email)) {
            return res.status(400).json({ message: 'You cannot remove your own admin access.' });
        }

        await pool.query('DELETE FROM console_admins WHERE id = ?', [id]);
        res.json({ message: 'Admin removed.' });
    } catch (error) {
        console.error('Admin Delete Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

/**
 * One student, drilled down.
 *
 * Accepts either a numeric `Students.id` or an email, because a roster member
 * who has never signed in has no `Students` row to key on — and those are the
 * students most likely to be looked up.
 */
exports.getStudentDetail = async (req, res) => {
    try {
        const pool = await getPool;
        const key = decodeURIComponent(req.params.studentId || '');
        const byEmail = key.includes('@');

        // Roster record is the source of truth for identity; the Students row may
        // not exist yet. A HOD asking for a student outside their department
        // gets the same 404 as for one who does not exist.
        const scope = rosterScope(req, 'al');
        const [[roster]] = await pool.query(
            byEmail
                ? `SELECT al.*, s.id AS student_id, s.created_at AS registered_at
                     FROM allowed_students al
                     LEFT JOIN Students s ON LOWER(s.email) = LOWER(al.email)
                    WHERE LOWER(al.email) = LOWER(?) AND ${scope.sql}`
                : `SELECT al.*, s.id AS student_id, s.created_at AS registered_at
                     FROM Students s
                     LEFT JOIN allowed_students al ON LOWER(s.email) = LOWER(al.email)
                    WHERE s.id = ? AND ${scope.sql}`,
            [byEmail ? key : parseInt(key, 10), ...scope.params]
        );

        if (!roster) return res.status(404).json({ message: 'Student not found' });
        const studentId = roster.student_id || null;
        const scopeExam = examScope(req, 'e.id');
        const scopeAttemptExam = examScope(req, 'a.exam_id');
        const scopeLegacy = legacyScope(req, 't.id');
        const scopeViolationTest = violationScope(req, 'v');

        // Every active mock exam offered to this student, whether or not they
        // have sat it — a row of zeroes is the most useful row on this screen —
        // plus any other exam they did sit. A HOD sees only their own tests.
        const [allExamStats] = await pool.query(`
            SELECT e.id, e.code, e.title, e.department, e.disciplines,
                   e.total_questions, e.duration_minutes,
                   COUNT(a.id)                  AS attempts,
                   MAX(a.score)                 AS best_score,
                   ROUND(AVG(a.score), 2)       AS avg_score,
                   MAX(a.max_score)             AS max_score,
                   ROUND(MAX(a.score / NULLIF(a.max_score, 0)) * 100, 1) AS best_pct,
                   MAX(a.submitted_at)          AS last_attempt_at,
                   COALESCE(SUM(a.violation_count), 0) AS violations
            FROM Mock_Exams e
            LEFT JOIN Exam_Attempts a
                   ON a.exam_id = e.id AND a.status = 'submitted' AND a.student_id = ?
            WHERE e.is_active = 1 AND ${scopeExam.sql}
            GROUP BY e.id
            ORDER BY e.title
        `, [studentId, ...scopeExam.params]);
        const studentDepts = departmentsOf(roster);
        const examStats = allExamStats.filter(e => examServes(e, studentDepts) || Number(e.attempts) > 0);

        let attempts = [];
        let violations = [];

        if (studentId) {
            [attempts] = await pool.query(`
                SELECT a.id, 'mock' AS kind, e.title, a.score, a.max_score,
                       a.total_correct, a.total_wrong, a.total_answered,
                       a.time_taken_seconds, a.violation_count, a.auto_submitted,
                       a.submitted_at AS created_at
                  FROM Exam_Attempts a
                  JOIN Mock_Exams e ON e.id = a.exam_id
                 WHERE a.student_id = ? AND a.status = 'submitted' AND ${scopeAttemptExam.sql}
                UNION ALL
                SELECT r.id, 'legacy' AS kind, t.title, r.score, t.total_questions * 4 AS max_score,
                       NULL, NULL, NULL,
                       r.time_taken_seconds, 0, 0,
                       r.created_at
                  FROM Test_Results r
                  JOIN Tests t ON t.id = r.test_id
                 WHERE r.student_id = ? AND ${scopeLegacy.sql}
                 ORDER BY created_at DESC
            `, [studentId, ...scopeAttemptExam.params, studentId]);

            // test_id is NULL for mock violations, so this must LEFT JOIN Tests.
            [violations] = await pool.query(`
                SELECT v.id, v.violation_type, v.violation_count, v.auto_submitted, v.created_at,
                       COALESCE(t.title, e.title, '—') AS test_title
                  FROM Test_Violations v
                  LEFT JOIN Tests t ON t.id = v.test_id
                  LEFT JOIN Exam_Attempts a ON a.id = v.attempt_id
                  LEFT JOIN Mock_Exams e ON e.id = a.exam_id
                 WHERE v.student_id = ? AND ${scopeViolationTest.sql}
                 ORDER BY v.created_at DESC
            `, [studentId, ...scopeViolationTest.params]);
        }

        res.json({
            student: {
                id: studentId,
                name: roster.name,
                email: roster.email,
                roll_number: roster.roll_number,
                programme: roster.programme,
                discipline: roster.discipline,
                secondary_discipline: roster.secondary_discipline || null,
                registered_at: roster.registered_at,
                has_signed_in: Boolean(studentId)
            },
            examStats,
            attempts,
            violations
        });
    } catch (error) {
        console.error('Admin Student Detail Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Tests ────────────────────────────────────────────────────────────────────

exports.getTests = async (req, res) => {
    try {
        const pool = await getPool;
        // Every test the caller may see is listed — all of them for an admin, a
        // HOD's own department's mock tests otherwise — and the figures count
        // only the caller's students.
        const scopeResult = studentScope(req, 'r.student_id');
        const scopeAttempt = studentScope(req, 'a.student_id');
        const scopeLegacy = legacyScope(req, 't.id');
        const scopeExam = examScope(req, 'e.id');

        const [tests] = await pool.query(`
            SELECT t.id, 'legacy' AS kind, t.title, t.duration_minutes, t.total_questions,
                   t.created_at,
                   COUNT(DISTINCT r.student_id) AS unique_students,
                   COUNT(r.id) AS attempt_count,
                   ROUND(AVG(r.score), 2) AS avg_score,
                   MAX(r.score) AS max_score,
                   MIN(r.score) AS min_score,
                   (SELECT COUNT(*) FROM Questions q WHERE q.test_id = t.id) AS question_count
            FROM Tests t
            LEFT JOIN Test_Results r ON t.id = r.test_id AND ${scopeResult.sql}
            WHERE ${scopeLegacy.sql}
            GROUP BY t.id

            UNION ALL

            -- A mock exam's "question count" is its bank size, not a fixed paper:
            -- that is the pool each attempt's 50 questions are drawn from.
            SELECT e.id, 'mock' AS kind, e.title, e.duration_minutes, e.total_questions,
                   e.created_at,
                   COUNT(DISTINCT a.student_id) AS unique_students,
                   COUNT(a.id) AS attempt_count,
                   ROUND(AVG(a.score), 2) AS avg_score,
                   MAX(a.score) AS max_score,
                   MIN(a.score) AS min_score,
                   (SELECT COUNT(*) FROM Question_Bank qb
                     WHERE qb.is_active = 1
                       AND (qb.department = e.department
                            OR qb.department IN (SELECT s2.source_department FROM Mock_Exam_Sections s2
                                                  WHERE s2.exam_id = e.id))) AS question_count
            FROM Mock_Exams e
            LEFT JOIN Exam_Attempts a
                   ON a.exam_id = e.id AND a.status = 'submitted' AND ${scopeAttempt.sql}
            WHERE e.is_active = 1 AND e.kind = 'department' AND ${scopeExam.sql}
            GROUP BY e.id
        `, [...scopeResult.params, ...scopeAttempt.params, ...scopeExam.params]);

        // Alphanumeric by title: case-insensitive, with numbers in numeric
        // order ("Mock 2" before "Mock 10"), which SQL's ORDER BY can't do.
        const byTitle = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
        tests.sort((a, b) => byTitle.compare(String(a.title || ''), String(b.title || '')) || a.id - b.id);

        res.json({ tests });
    } catch (error) {
        console.error('Admin Tests Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Attempts ─────────────────────────────────────────────────────────────────

exports.getAttempts = async (req, res) => {
    try {
        const pool = await getPool;
        const { test_id, student_id, page = 1, limit = 20 } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        // `test_id` from the filter dropdown is prefixed to say which kind it is
        // ("mock:3" / "legacy:2"), so one filter can drive both halves of the union.
        const filter = String(test_id || '');
        const filterKind = filter.includes(':') ? filter.split(':')[0] : null;
        const filterId = filter.includes(':') ? filter.split(':')[1] : filter;

        const scopeResult = studentScope(req, 'r.student_id');
        const scopeAttempt = studentScope(req, 'a.student_id');
        const scopeExam = examScope(req, 'a.exam_id');
        const legacyWhere = [legacyScope(req, 't.id').sql, scopeResult.sql];
        const legacyParams = [...scopeResult.params];
        const mockWhere = ["a.status = 'submitted'", scopeAttempt.sql, scopeExam.sql];
        const mockParams = [...scopeAttempt.params, ...scopeExam.params];

        if (filter) {
            // A filter naming one kind blanks the other half of the union.
            if (filterKind === 'mock') {
                legacyWhere.push('1=0');
                mockWhere.push('a.exam_id = ?');
                mockParams.push(filterId);
            } else if (filterKind === 'legacy') {
                mockWhere.push('1=0');
                legacyWhere.push('r.test_id = ?');
                legacyParams.push(filterId);
            } else {
                // Unprefixed id (older UI) — match either side.
                legacyWhere.push('r.test_id = ?');
                legacyParams.push(filterId);
                mockWhere.push('a.exam_id = ?');
                mockParams.push(filterId);
            }
        }
        if (student_id) {
            legacyWhere.push('r.student_id = ?');
            legacyParams.push(student_id);
            mockWhere.push('a.student_id = ?');
            mockParams.push(student_id);
        }

        const unionSql = `
            SELECT r.id, 'legacy' AS kind, s.name AS student_name, s.roll_number, s.branch,
                   t.title AS test_title, r.score,
                   t.total_questions * 4 AS max_score,
                   r.time_taken_seconds, r.created_at,
                   CASE WHEN v.id IS NOT NULL THEN 1 ELSE 0 END AS has_violation
            FROM Test_Results r
            JOIN Students s ON r.student_id = s.id
            JOIN Tests t ON r.test_id = t.id
            LEFT JOIN Test_Violations v ON v.result_id = r.id
            WHERE ${legacyWhere.join(' AND ')}

            UNION ALL

            SELECT a.id, 'mock' AS kind, s.name AS student_name, s.roll_number, s.branch,
                   e.title AS test_title, a.score,
                   a.max_score,
                   a.time_taken_seconds, a.submitted_at AS created_at,
                   CASE WHEN a.violation_count > 0 THEN 1 ELSE 0 END AS has_violation
            FROM Exam_Attempts a
            JOIN Students s ON a.student_id = s.id
            JOIN Mock_Exams e ON a.exam_id = e.id
            WHERE ${mockWhere.join(' AND ')}
        `;

        const [[{ total }]] = await pool.query(
            `SELECT COUNT(*) AS total FROM (${unionSql}) AS all_attempts`,
            [...legacyParams, ...mockParams]
        );

        const [attempts] = await pool.query(
            `SELECT * FROM (${unionSql}) AS all_attempts
             ORDER BY created_at DESC
             LIMIT ? OFFSET ?`,
            [...legacyParams, ...mockParams, parseInt(limit), offset]
        );

        res.json({ total, attempts });
    } catch (error) {
        console.error('Admin Attempts Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

exports.getAttemptDetail = async (req, res) => {
    try {
        const pool = await getPool;
        const resultId = req.params.resultId;

        // Mock attempts live in a different pair of tables; same response shape.
        if (req.query.kind === 'mock') {
            return getMockAttemptDetail(pool, req, resultId, res);
        }

        const scope = studentScope(req, 'r.student_id');
        const [results] = await pool.query(`
            SELECT r.*, s.name AS student_name, s.roll_number, s.email, t.title AS test_title
            FROM Test_Results r
            JOIN Students s ON r.student_id = s.id
            JOIN Tests t ON r.test_id = t.id
            WHERE r.id = ? AND ${legacyScope(req, 't.id').sql} AND ${scope.sql}
        `, [resultId, ...scope.params]);

        if (results.length === 0) return res.status(404).json({ message: 'Attempt not found' });
        const resultData = results[0];

        // Fetch the student's submitted answers
        const [answerRows] = await pool.query(
            'SELECT answers FROM Test_Result_Answers WHERE result_id = ?',
            [resultId]
        );
        const submittedAnswers = answerRows.length > 0
            ? (typeof answerRows[0].answers === 'string' ? JSON.parse(answerRows[0].answers) : answerRows[0].answers)
            : {};

        // Fetch all questions for this test with correct answers (admin can see them)
        const [questions] = await pool.query(`
            SELECT q.id, q.question_text, q.image_url, q.options, q.correct_answer, q.question_type,
                   q.marks, q.negative_marks, s.section_name
            FROM Questions q
            LEFT JOIN Test_Sections s ON q.section_id = s.id
            WHERE q.test_id = ?
            ORDER BY s.id, q.id
        `, [resultData.test_id]);

        const annotated = questions.map(q => {
            const studentAns = submittedAnswers[q.id];
            const isCorrect = (q.question_type === 'NAT')
                ? String(studentAns || '').trim() === String(q.correct_answer).trim()
                : studentAns === q.correct_answer;
            // Same rule as the legacy grader (testController.submitTest): full
            // marks if right, the question's negative marks off if wrong.
            let marksAwarded = 0;
            if (studentAns) {
                marksAwarded = isCorrect ? parseFloat(q.marks ?? 4) : -parseFloat(q.negative_marks ?? 1);
            }
            return {
                ...q,
                marks_awarded: marksAwarded,
                student_answer: studentAns || null,
                is_correct: studentAns ? isCorrect : null,
                is_skipped: !studentAns
            };
        });

        res.json({ result: resultData, answers: submittedAnswers, questions: annotated });
    } catch (error) {
        console.error('Admin Attempt Detail Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};


/**
 * Admin view of one mock attempt. Returns the same { result, questions } shape as
 * the legacy detail above so the console renders both through one code path.
 * Questions here are images, so `question_text` carries a readable label instead.
 */
async function getMockAttemptDetail(pool, req, attemptId, res) {
    const scope = studentScope(req, 'a.student_id');
    const scopeExam = examScope(req, 'a.exam_id');
    const [[result]] = await pool.query(`
        SELECT a.id, a.student_id, a.exam_id, a.score, a.max_score, a.total_questions,
               a.total_correct, a.total_wrong, a.total_answered, a.time_taken_seconds,
               a.violation_count, a.auto_submitted, a.submitted_at AS created_at,
               s.name AS student_name, s.roll_number, s.email, e.title AS test_title
        FROM Exam_Attempts a
        JOIN Students s ON a.student_id = s.id
        JOIN Mock_Exams e ON a.exam_id = e.id
        WHERE a.id = ? AND a.status = 'submitted' AND ${scope.sql} AND ${scopeExam.sql}
    `, [attemptId, ...scope.params, ...scopeExam.params]);

    if (!result) return res.status(404).json({ message: 'Attempt not found' });

    const [rows] = await pool.query(`
        SELECT aq.position, aq.section_name, aq.submitted_answer, aq.is_correct, aq.marks_awarded,
               qb.id, qb.image_url, qb.image_filename, qb.question_type, qb.correct_answer,
               qb.answer_min, qb.answer_max,
               qb.marks, qb.negative_marks, qb.year, qb.section AS source_section
        FROM Attempt_Questions aq
        JOIN Question_Bank qb ON qb.id = aq.question_id
        WHERE aq.attempt_id = ?
        ORDER BY aq.section_order, aq.position
    `, [attemptId]);

    const questions = rows.map(q => ({
        id: q.id,
        // No question text exists for these — the question is the PNG. The source
        // filename is the most useful thing an admin can look a question up by.
        question_text: `${q.image_filename}${q.year ? ` (${q.year})` : ''}`,
        image_url: q.image_url,
        options: null,
        correct_answer: q.correct_answer,
        // NAT keys can accept a range of values.
        answer_min: q.answer_min === null ? null : parseFloat(q.answer_min),
        answer_max: q.answer_max === null ? null : parseFloat(q.answer_max),
        question_type: q.question_type,
        marks: parseFloat(q.marks),
        negative_marks: parseFloat(q.negative_marks),
        // What this student got for the question, as graded at submit.
        marks_awarded: q.marks_awarded === null ? 0 : parseFloat(q.marks_awarded),
        section_name: q.section_name,
        student_answer: q.submitted_answer,
        is_correct: q.submitted_answer === null ? null : Boolean(q.is_correct),
        is_skipped: q.submitted_answer === null
    }));

    res.json({ result, answers: {}, questions });
}

// ─── Warnings ─────────────────────────────────────────────────────────────────

exports.getWarnings = async (req, res) => {
    try {
        const pool = await getPool;
        const { test_id, student_id, auto_submitted, page = 1, limit = 20 } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        // `test_id` from the filter dropdown is prefixed by kind ("legacy:2" /
        // "mock:3"), the same convention getTestsList/getAttempts use — this
        // was previously compared as-is against v.test_id, a numeric column, so
        // the prefixed string never matched anything and the filter silently
        // did nothing. A mock-exam violation also has no row in Tests at all
        // (v.test_id is NULL, it points at an attempt instead), so filtering
        // "by test" for that half has to go through the Exam_Attempts /
        // Mock_Exams join, not v.test_id.
        const filter = String(test_id || '');
        const filterKind = filter.includes(':') ? filter.split(':')[0] : null;
        const filterId = filter.includes(':') ? filter.split(':')[1] : filter;

        const studentsOnly = studentScope(req, 'v.student_id');
        const testsOnly = violationScope(req, 'v');
        const scope = {
            sql: `${studentsOnly.sql} AND ${testsOnly.sql}`,
            params: [...studentsOnly.params, ...testsOnly.params]
        };
        let where = `WHERE ${scope.sql}`;
        const params = [...scope.params];

        if (filter) {
            if (filterKind === 'mock') {
                where += ' AND e.id = ?';
                params.push(filterId);
            } else if (filterKind === 'legacy') {
                where += ' AND v.test_id = ?';
                params.push(filterId);
            } else {
                // Unprefixed id (defensive fallback) — match either side.
                where += ' AND (v.test_id = ? OR e.id = ?)';
                params.push(filterId, filterId);
            }
        }
        if (student_id) { where += ' AND v.student_id = ?'; params.push(student_id); }
        if (auto_submitted === '1' || auto_submitted === 'true') {
            where += ' AND v.auto_submitted = 1';
        }

        // A mock-exam violation has no row in Tests (it points at an attempt
        // instead), so both joins have to be outer or those rows vanish from the
        // list while still being counted in the totals above. Both the count and
        // the row query need the same joins now that the mock-exam filter above
        // depends on them too.
        const fromClause = `
            FROM Test_Violations v
            JOIN Students s ON v.student_id = s.id
            LEFT JOIN Tests t ON v.test_id = t.id
            LEFT JOIN Exam_Attempts a ON v.attempt_id = a.id
            LEFT JOIN Mock_Exams e ON a.exam_id = e.id
        `;

        const [[{ total }]] = await pool.query(
            `SELECT COUNT(*) AS total ${fromClause} ${where}`,
            params
        );

        const [violations] = await pool.query(`
            SELECT v.id, s.name AS student_name, s.roll_number, s.email, s.branch,
                   COALESCE(t.title, e.title, 'Unknown test') AS test_title,
                   v.violation_type, v.violation_count,
                   v.auto_submitted, v.created_at
            ${fromClause}
            ${where}
            ORDER BY v.created_at DESC
            LIMIT ? OFFSET ?
        `, [...params, parseInt(limit), offset]);

        // Summary stats
        const [[{ total_violations }]] = await pool.query(
            `SELECT COUNT(*) AS total_violations FROM Test_Violations v WHERE ${scope.sql}`,
            scope.params
        );
        const [[{ auto_submitted_count }]] = await pool.query(
            `SELECT COUNT(*) AS auto_submitted_count FROM Test_Violations v
              WHERE v.auto_submitted = 1 AND ${scope.sql}`,
            scope.params
        );

        res.json({ total, violations, summary: { total_violations, auto_submitted_count } });
    } catch (error) {
        console.error('Admin Warnings Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Questions Analytics ──────────────────────────────────────────────────────

// Mock_Exam_Sections.source_sections holds a JSON array; anything else is "no limit".
function jsonArray(value) {
    if (Array.isArray(value)) return value;
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

/**
 * Every Question_Bank id the given mock exams can put on a paper, mapped to
 * the test and section it is listed under ({ test_title, section_name }).
 *
 * A department mock draws each section from one department's bank (its own,
 * or another's: EE's paper has EC and IN sections), optionally limited to some
 * of that bank's sections, exactly as mockController.startAttempt draws. A
 * company mock's questions are its fixed papers (Company_Mock_Papers).
 *
 * A question in several pools (an EC question is in both the EC and the EE
 * mock) is listed once, under its own department's test where there is one.
 */
async function questionPoolsOf(pool, exams) {
    const candidates = []; // { id, test_title, section_name, rank }
    const ordered = [...exams].sort((a, b) => a.id - b.id);

    for (const exam of ordered) {
        if (exam.kind === 'company') {
            const [rows] = await pool.query(
                'SELECT DISTINCT question_id, section_name FROM Company_Mock_Papers WHERE exam_id = ?',
                [exam.id]
            );
            rows.forEach(r => candidates.push({
                id: r.question_id, test_title: exam.title, section_name: r.section_name, rank: 2
            }));
            continue;
        }

        const [sections] = await pool.query(
            `SELECT section_name, source_department, source_sections
               FROM Mock_Exam_Sections WHERE exam_id = ? ORDER BY sort_order, id`,
            [exam.id]
        );
        for (const section of sections) {
            const department = section.source_department || exam.department;
            const sourceSections = jsonArray(section.source_sections);
            let sql = 'SELECT id FROM Question_Bank WHERE department = ? AND is_active = 1';
            const params = [department];
            if (sourceSections.length) {
                sql += ' AND section IN (?)';
                params.push(sourceSections);
            }
            const [rows] = await pool.query(sql, params);
            const rank = department === exam.department ? 0 : 1;
            rows.forEach(r => candidates.push({
                id: r.id, test_title: exam.title, section_name: section.section_name, rank
            }));
        }
    }

    // Stable sort: own-department entries first, then borrowed, then company.
    candidates.sort((a, b) => a.rank - b.rank);
    const pools = new Map();
    for (const c of candidates) {
        if (!pools.has(c.id)) pools.set(c.id, { test_title: c.test_title, section_name: c.section_name });
    }
    return pools;
}

exports.getQuestions = async (req, res) => {
    try {
        const pool = await getPool;
        const { test_id, page = 1, limit = 30 } = req.query;
        const offset = (parseInt(page) - 1) * parseInt(limit);

        // `test_id` from the filter dropdown is prefixed by kind ("legacy:2" /
        // "mock:3"), the same convention getTestsList/getAttempts use — this
        // was previously compared as-is against q.test_id, a numeric column,
        // so the prefixed string never matched anything and the filter
        // silently returned every legacy question regardless of selection.
        // Mock exams (randomised papers drawn from Question_Bank) weren't
        // covered by this endpoint at all, so picking one from the dropdown
        // always came back empty — that half is added below.
        const filter = String(test_id || '');
        const filterKind = filter.includes(':') ? filter.split(':')[0] : null;
        const filterId = filter.includes(':') ? filter.split(':')[1] : filter;
        // Legacy tests belong to no department, so a HOD gets mock questions only.
        const wantLegacy = (!filter || filterKind === 'legacy') && req.access.role === 'admin';
        const wantMock = !filter || filterKind === 'mock';

        const annotated = [];

        // ── Legacy fixed-paper questions ────────────────────────────────────
        if (wantLegacy) {
            const legacyId = filterKind === 'legacy' ? filterId : (filterKind ? null : filter);
            const legacyWhere = `WHERE ${legacyScope(req, 't.id').sql}${legacyId ? ' AND q.test_id = ?' : ''}`;
            const legacyParams = legacyId ? [legacyId] : [];

            const [questions] = await pool.query(`
                SELECT q.id, q.question_text, q.question_type, q.marks, q.negative_marks,
                       q.correct_answer, t.title AS test_title, s.section_name
                FROM Questions q
                JOIN Tests t ON q.test_id = t.id
                LEFT JOIN Test_Sections s ON q.section_id = s.id
                ${legacyWhere}
                ORDER BY q.test_id, q.id
            `, legacyParams);

            if (questions.length) {
                // Fetch answer data for accuracy computation — the caller's
                // students' answers only.
                const scope = studentScope(req, 'tr.student_id');
                const [answerRows] = await pool.query(`
                    SELECT tra.answers
                    FROM Test_Result_Answers tra
                    JOIN Test_Results tr ON tra.result_id = tr.id
                    WHERE ${scope.sql} ${legacyId ? 'AND tr.test_id = ?' : ''}
                `, legacyId ? [...scope.params, legacyId] : scope.params);

                // Build per-question stats
                const qStats = {}; // { qId: { attempts, correct } }
                for (const row of answerRows) {
                    const answers = typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers;
                    for (const [qId, ans] of Object.entries(answers)) {
                        if (!qStats[qId]) qStats[qId] = { attempts: 0, correct: 0 };
                        if (ans) {
                            qStats[qId].attempts++;
                            // We need the correct answer — find it from questions array
                            const qDef = questions.find(q => String(q.id) === String(qId));
                            if (qDef) {
                                const isCorrect = qDef.question_type === 'NAT'
                                    ? String(ans).trim() === String(qDef.correct_answer).trim()
                                    : ans === qDef.correct_answer;
                                if (isCorrect) qStats[qId].correct++;
                            }
                        }
                    }
                }

                for (const q of questions) {
                    const s = qStats[q.id] || { attempts: 0, correct: 0 };
                    const accuracy = s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null;
                    annotated.push({
                        id: `legacy-${q.id}`,
                        question_text: q.question_text,
                        test_title: q.test_title,
                        section_name: q.section_name,
                        question_type: q.question_type,
                        marks: q.marks,
                        attempt_count: s.attempts,
                        correct_count: s.correct,
                        accuracy_pct: accuracy,
                        difficulty: accuracy === null ? 'unattempted'
                            : accuracy >= 70 ? 'easy'
                            : accuracy >= 40 ? 'medium'
                            : 'hard'
                    });
                }
            }
        }

        // ── Mock exam question-bank questions ───────────────────────────────
        // Every question a mock exam can draw is listed, attempted or not, so
        // a test's whole bank shows up here (the CSE mock's 508, not just the
        // ones some attempt happened to draw). Correctness is already stored
        // per attempt at submission time (Attempt_Questions.is_correct), so the
        // stats are a straight aggregation rather than re-grading.
        if (wantMock) {
            const mockId = filterKind === 'mock' ? filterId : null;

            // The exams whose pools are listed: the one picked in the filter,
            // or every active exam the caller may see.
            const scopeExamE = examScope(req, 'e.id');
            const [exams] = await pool.query(
                `SELECT e.id, e.kind, e.department, e.title FROM Mock_Exams e
                  WHERE ${scopeExamE.sql} AND ${mockId ? 'e.id = ?' : 'e.is_active = 1'}`,
                [...scopeExamE.params, ...(mockId ? [mockId] : [])]
            );
            const poolEntries = await questionPoolsOf(pool, exams);

            const scope = studentScope(req, 'a.student_id');
            const scopeExam = examScope(req, 'a.exam_id');
            const mockWhere = `WHERE ${scope.sql} AND ${scopeExam.sql}${mockId ? ' AND a.exam_id = ?' : ''}`;
            const mockParams = [...scope.params, ...scopeExam.params, ...(mockId ? [mockId] : [])];

            const [rows] = await pool.query(`
                SELECT qb.id AS question_id, qb.question_type, qb.marks,
                       qb.image_filename, qb.year,
                       e.title AS test_title,
                       aq.submitted_answer, aq.is_correct, aq.section_name
                FROM Attempt_Questions aq
                JOIN Exam_Attempts a ON aq.attempt_id = a.id AND a.status = 'submitted'
                JOIN Mock_Exams e ON a.exam_id = e.id
                JOIN Question_Bank qb ON qb.id = aq.question_id
                ${mockWhere}
            `, mockParams);

            // No question text exists for these — the question is a PNG. The
            // source filename is the most useful label.
            const labelOf = q => `${q.image_filename || ('Question ' + q.id)}${q.year ? ` (${q.year})` : ''}`;

            const mStats = {}; // { questionId: { meta, attempts, correct } }

            // The pool first, with zero stats: a question no attempt has drawn
            // yet still gets its row.
            const poolIds = [...poolEntries.keys()];
            for (let i = 0; i < poolIds.length; i += 5000) {
                const [bankRows] = await pool.query(
                    `SELECT id, question_type, marks, image_filename, year
                       FROM Question_Bank WHERE id IN (?)`,
                    [poolIds.slice(i, i + 5000)]
                );
                for (const q of bankRows) {
                    const entry = poolEntries.get(q.id);
                    mStats[q.id] = {
                        question_type: q.question_type,
                        marks: q.marks,
                        label: labelOf(q),
                        test_title: entry.test_title,
                        section_name: entry.section_name,
                        attempts: 0,
                        correct: 0
                    };
                }
            }

            // Then the attempts. A question served earlier but no longer in a
            // pool (since deactivated, say) keeps its row too.
            for (const row of rows) {
                if (!mStats[row.question_id]) {
                    mStats[row.question_id] = {
                        question_type: row.question_type,
                        marks: row.marks,
                        label: labelOf({ id: row.question_id, image_filename: row.image_filename, year: row.year }),
                        test_title: row.test_title,
                        section_name: row.section_name,
                        attempts: 0,
                        correct: 0
                    };
                }
                const answered = row.submitted_answer !== null && row.submitted_answer !== undefined
                    && String(row.submitted_answer).trim() !== '';
                if (answered) {
                    mStats[row.question_id].attempts++;
                    if (row.is_correct) mStats[row.question_id].correct++;
                }
            }

            for (const [qId, s] of Object.entries(mStats)) {
                const accuracy = s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null;
                annotated.push({
                    id: `mock-${qId}`,
                    question_text: s.label,
                    test_title: s.test_title,
                    section_name: s.section_name,
                    question_type: s.question_type,
                    marks: s.marks,
                    attempt_count: s.attempts,
                    correct_count: s.correct,
                    accuracy_pct: accuracy,
                    difficulty: accuracy === null ? 'unattempted'
                        : accuracy >= 70 ? 'easy'
                        : accuracy >= 40 ? 'medium'
                        : 'hard'
                });
            }
        }

        // Both halves were loaded in full to aggregate correctly, so paginate
        // here rather than in SQL — same as before for the legacy-only case.
        annotated.sort((a, b) => (a.test_title || '').localeCompare(b.test_title || '') || (a.id < b.id ? -1 : 1));
        const total = annotated.length;
        const questions = annotated.slice(offset, offset + parseInt(limit));

        res.json({ total, questions });
    } catch (error) {
        console.error('Admin Questions Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

/**
 * Full detail of one question, opened from the Questions list. `:id` is the
 * list's own id: "legacy-<Questions.id>" or "mock-<Question_Bank.id>".
 *
 * Returns the question itself (text / image, options, answer key, marks) plus
 * response stats over the caller's students: attempts, correct, and how often
 * each answer was given.
 */
exports.getQuestionDetail = async (req, res) => {
    try {
        const pool = await getPool;
        const m = String(req.params.id || '').match(/^(legacy|mock)-(\d+)$/);
        if (!m) return res.status(400).json({ message: 'Invalid question id' });
        const [, kind, id] = m;

        if (kind === 'legacy') {
            // Legacy tests belong to no department — admin only, as in the list.
            if (req.access.role !== 'admin') return res.status(404).json({ message: 'Question not found' });

            const [[q]] = await pool.query(`
                SELECT q.id, q.test_id, q.question_text, q.image_url, q.options, q.correct_answer,
                       q.question_type, q.marks, q.negative_marks,
                       t.title AS test_title, s.section_name
                FROM Questions q
                JOIN Tests t ON q.test_id = t.id
                LEFT JOIN Test_Sections s ON q.section_id = s.id
                WHERE q.id = ? AND ${legacyScope(req, 't.id').sql}
            `, [id]);
            if (!q) return res.status(404).json({ message: 'Question not found' });

            let options = q.options;
            if (typeof options === 'string') {
                try { options = JSON.parse(options); } catch (e) { options = null; }
            }

            const [answerRows] = await pool.query(`
                SELECT tra.answers
                FROM Test_Result_Answers tra
                JOIN Test_Results tr ON tra.result_id = tr.id
                WHERE tr.test_id = ?
            `, [q.test_id]);

            const isCorrect = ans => q.question_type === 'NAT'
                ? String(ans).trim() === String(q.correct_answer).trim()
                : ans === q.correct_answer;

            let attempts = 0, correct = 0, skipped = 0;
            const distribution = {};
            for (const row of answerRows) {
                let answers = row.answers;
                if (typeof answers === 'string') {
                    try { answers = JSON.parse(answers); } catch (e) { continue; }
                }
                const ans = answers ? answers[q.id] : undefined;
                if (!ans) { skipped++; continue; }
                attempts++;
                if (isCorrect(ans)) correct++;
                const key = String(ans).trim();
                distribution[key] = (distribution[key] || 0) + 1;
            }

            return res.json({
                kind,
                id: `legacy-${q.id}`,
                question_text: q.question_text,
                image_url: q.image_url,
                options,
                correct_answer: q.correct_answer,
                question_type: q.question_type,
                marks: parseFloat(q.marks),
                negative_marks: parseFloat(q.negative_marks),
                test_title: q.test_title,
                section_name: q.section_name,
                stats: { attempts, correct, skipped, distribution }
            });
        }

        // ── Question bank (mock exams) ──────────────────────────────────────
        const [[q]] = await pool.query(`
            SELECT id, department, section, source_subject, year, source_question_no,
                   question_type, correct_answer, answer_min, answer_max,
                   marks, negative_marks, image_filename, image_url, is_active
            FROM Question_Bank WHERE id = ?
        `, [id]);
        if (!q) return res.status(404).json({ message: 'Question not found' });

        const scope = studentScope(req, 'a.student_id');
        const scopeExam = examScope(req, 'a.exam_id');
        const [rows] = await pool.query(`
            SELECT aq.submitted_answer, aq.is_correct, aq.section_name, e.title AS test_title
            FROM Attempt_Questions aq
            JOIN Exam_Attempts a ON aq.attempt_id = a.id AND a.status = 'submitted'
            JOIN Mock_Exams e ON a.exam_id = e.id
            WHERE aq.question_id = ? AND ${scope.sql} AND ${scopeExam.sql}
        `, [id, ...scope.params, ...scopeExam.params]);

        // A HOD only sees bank questions their own tests can draw, or did draw
        // — the same set the list shows them.
        if (req.access.role !== 'admin' && !rows.length) {
            const [ownExams] = req.access.examIds.length
                ? await pool.query(
                    'SELECT id, kind, department, title FROM Mock_Exams WHERE id IN (?)',
                    [req.access.examIds])
                : [[]];
            const ownPool = await questionPoolsOf(pool, ownExams);
            if (!ownPool.has(q.id)) {
                return res.status(404).json({ message: 'Question not found' });
            }
        }

        let attempts = 0, correct = 0, skipped = 0;
        const distribution = {};
        const tests = new Set();
        const sections = new Set();
        for (const r of rows) {
            if (r.test_title) tests.add(r.test_title);
            if (r.section_name) sections.add(r.section_name);
            const ans = r.submitted_answer;
            if (ans === null || ans === undefined || String(ans).trim() === '') { skipped++; continue; }
            attempts++;
            if (r.is_correct) correct++;
            const key = String(ans).trim();
            distribution[key] = (distribution[key] || 0) + 1;
        }

        res.json({
            kind,
            id: `mock-${q.id}`,
            question_text: null,
            image_url: q.image_url,
            image_filename: q.image_filename,
            options: null,
            correct_answer: q.correct_answer,
            answer_min: q.answer_min === null ? null : parseFloat(q.answer_min),
            answer_max: q.answer_max === null ? null : parseFloat(q.answer_max),
            question_type: q.question_type,
            marks: parseFloat(q.marks),
            negative_marks: parseFloat(q.negative_marks),
            department: q.department,
            source_section: q.section,
            source_subject: q.source_subject,
            year: q.year,
            source_question_no: q.source_question_no,
            is_active: Boolean(q.is_active),
            test_title: [...tests].join(', ') || null,
            section_name: [...sections].join(', ') || null,
            stats: { attempts, correct, skipped, distribution }
        });
    } catch (error) {
        console.error('Admin Question Detail Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── CSV Export ───────────────────────────────────────────────────────────────

/**
 * Exports.
 *
 * Every type is driven by the SAME query the screen uses, with the same filters,
 * so a downloaded sheet always matches what the admin was looking at. Columns
 * are declared explicitly rather than relying on SELECT order, which silently
 * mis-aligns headers the moment a query changes.
 *
 * `?format=xlsx` (default) returns a real workbook; `?format=csv` the flat file.
 */

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

const fmtDateCell = v => {
    if (!v) return '';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
};

const yesNo = v => (Number(v) ? 'Yes' : 'No');

function sendWorkbook(res, { sheetName, columns, rows, filename, format }) {
    const header = columns.map(c => c.header);
    const body = rows.map(r => columns.map(c => {
        const raw = c.map ? c.map(r) : r[c.key];
        return raw === null || raw === undefined ? '' : raw;
    }));

    if (format === 'csv') {
        const escape = v => {
            const str = String(v);
            return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
        };
        const csv = [header, ...body].map(line => line.map(escape).join(',')).join('\r\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
        // BOM so Excel opens UTF-8 names correctly on Windows.
        return res.send('﻿' + csv);
    }

    const XLSX = require('xlsx');
    const sheet = XLSX.utils.aoa_to_sheet([header, ...body]);
    sheet['!cols'] = columns.map(c => ({ wch: c.width || 16 }));
    // Autofilter gives the header row dropdowns so the office can slice the sheet
    // without touching the portal. (Freeze panes are not written by xlsx 0.18.x,
    // so there is no point setting '!freeze' here.)
    sheet['!autofilter'] = {
        ref: XLSX.utils.encode_range({
            s: { r: 0, c: 0 },
            e: { r: body.length, c: columns.length - 1 }
        })
    };

    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, sheetName.slice(0, 31));
    const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
    res.send(buffer);
}

exports.exportData = async (req, res) => {
    try {
        const pool = await getPool;
        const { type } = req.params;
        const format = req.query.format === 'csv' ? 'csv' : 'xlsx';

        // Every sheet below is limited to the caller's students, exactly like
        // the screens they mirror (a no-op for admins).

        // ── Roster / compliance: the filtered screen, as a sheet ──────────
        if (type === 'roster' || type === 'students') {
            const { sql, params } = buildRosterQuery(req.query, {
                scope: rosterScope(req),
                exams: examScope(req, 'a.exam_id')
            });
            const orderBy = ROSTER_SORTS[req.query.sort] || ROSTER_SORTS.attempts_asc;
            const [rows] = await pool.query(`SELECT * FROM (${sql}) AS r ORDER BY ${orderBy}`, params);

            return sendWorkbook(res, {
                sheetName: 'Compliance',
                filename: `mock-compliance_${stamp()}`,
                format,
                rows,
                columns: [
                    { header: 'Roll No', key: 'roll_number', width: 14 },
                    { header: 'Name', key: 'name', width: 26 },
                    { header: 'Email', key: 'email', width: 30 },
                    { header: 'Programme', key: 'programme', width: 14 },
                    { header: 'Discipline', key: 'discipline', width: 14 },
                    { header: 'Second Major', key: 'secondary_discipline', width: 14 },
                    { header: 'Signed In', width: 11, map: r => yesNo(r.student_id) },
                    { header: 'Mocks Taken', key: 'attempts', width: 13 },
                    { header: 'Distinct Exams', key: 'exams_attempted', width: 15 },
                    { header: 'Best Score', key: 'best_score', width: 12 },
                    { header: 'Best %', key: 'best_pct', width: 10 },
                    { header: 'Avg Score', key: 'avg_score', width: 12 },
                    { header: 'Avg %', key: 'avg_pct', width: 10 },
                    { header: 'Last Attempt', width: 18, map: r => fmtDateCell(r.last_attempt_at) },
                    { header: 'Violations', key: 'violations', width: 11 }
                ]
            });
        }

        // ── Every roster student against each of their exams ──────────────
        // One row per student per mock offered to them, including the zero
        // rows. This is the sheet to sort and send to a department office.
        if (type === 'matrix') {
            const scope = rosterScope(req, 'al');
            const scopeExam = examScope(req, 'e.id');
            const where = ['al.is_active = TRUE', scope.sql, scopeExam.sql];
            const params = [...scope.params, ...scopeExam.params];
            if (req.query.programme) { where.push('al.programme = ?'); params.push(req.query.programme); }
            if (req.query.discipline) {
                where.push('(al.discipline = ? OR al.secondary_discipline = ?)');
                params.push(req.query.discipline, req.query.discipline);
            }
            if (req.query.exam_id) { where.push('e.id = ?'); params.push(parseInt(req.query.exam_id, 10)); }

            const [pairs] = await pool.query(`
                SELECT al.roll_number, al.name, al.email, al.programme, al.discipline,
                       al.secondary_discipline,
                       e.title AS exam_title, e.code AS exam_code,
                       e.department, e.disciplines,
                       s.id AS student_id,
                       COUNT(a.id)            AS attempts,
                       MAX(a.score)           AS best_score,
                       MAX(a.max_score)       AS max_score,
                       ROUND(MAX(a.score / NULLIF(a.max_score, 0)) * 100, 1) AS best_pct,
                       ROUND(AVG(a.score), 2) AS avg_score,
                       MAX(a.submitted_at)    AS last_attempt_at
                FROM allowed_students al
                CROSS JOIN Mock_Exams e
                LEFT JOIN Students s ON LOWER(s.email) = LOWER(al.email)
                LEFT JOIN Exam_Attempts a
                       ON a.student_id = s.id AND a.exam_id = e.id AND a.status = 'submitted'
                WHERE ${where.join(' AND ')} AND e.is_active = 1 AND e.kind = 'department'
                GROUP BY al.id, e.id, al.roll_number, al.name, al.email,
                         al.programme, al.discipline, al.secondary_discipline,
                         e.title, e.code, e.department, e.disciplines, s.id
                ORDER BY al.name, e.title
            `, params);
            // An exam not offered to a student is no gap in their record, so
            // only keep it if they somehow sat it anyway.
            const rows = pairs.filter(r =>
                examServes(r, departmentsOf(r)) || Number(r.attempts) > 0);

            return sendWorkbook(res, {
                sheetName: 'Student x Exam',
                filename: `student-exam-matrix_${stamp()}`,
                format,
                rows,
                columns: [
                    { header: 'Roll No', key: 'roll_number', width: 14 },
                    { header: 'Name', key: 'name', width: 26 },
                    { header: 'Email', key: 'email', width: 30 },
                    { header: 'Programme', key: 'programme', width: 14 },
                    { header: 'Discipline', key: 'discipline', width: 14 },
                    { header: 'Second Major', key: 'secondary_discipline', width: 14 },
                    { header: 'Exam', key: 'exam_title', width: 40 },
                    { header: 'Attempted', width: 11, map: r => yesNo(r.attempts) },
                    { header: 'Attempts', key: 'attempts', width: 10 },
                    { header: 'Best Score', key: 'best_score', width: 12 },
                    { header: 'Out Of', key: 'max_score', width: 10 },
                    { header: 'Best %', key: 'best_pct', width: 10 },
                    { header: 'Avg Score', key: 'avg_score', width: 12 },
                    { header: 'Last Attempt', width: 18, map: r => fmtDateCell(r.last_attempt_at) }
                ]
            });
        }

        // ── Per-exam coverage summary ─────────────────────────────────────
        if (type === 'coverage') {
            const rows = await queryExamCoverage(pool, req);

            return sendWorkbook(res, {
                sheetName: 'Exam coverage',
                filename: `exam-coverage_${stamp()}`,
                format,
                rows,
                columns: [
                    { header: 'Exam', key: 'title', width: 40 },
                    { header: 'Code', key: 'code', width: 10 },
                    { header: 'Department', key: 'department', width: 14 },
                    { header: 'Questions', key: 'total_questions', width: 11 },
                    { header: 'Duration (min)', key: 'duration_minutes', width: 14 },
                    { header: 'Eligible Students', key: 'eligible', width: 17 },
                    { header: 'Students Attempted', key: 'students_attempted', width: 19 },
                    { header: 'Not Attempted', width: 15, map: r => Math.max(0, r.eligible - r.students_attempted) },
                    { header: 'Coverage %', width: 12, map: r => (r.eligible ? Math.round((r.students_attempted / r.eligible) * 1000) / 10 : 0) },
                    { header: 'Total Attempts', key: 'attempts', width: 14 },
                    { header: 'Avg %', key: 'avg_pct', width: 10 },
                    { header: 'Last Attempt', width: 18, map: r => fmtDateCell(r.last_attempt_at) }
                ]
            });
        }

        // ── Individual attempts (mock + legacy) ───────────────────────────
        if (type === 'attempts') {
            const scopeAttempt = studentScope(req, 'a.student_id');
            const scopeExam = examScope(req, 'a.exam_id');
            const scopeResult = studentScope(req, 'r.student_id');
            const where = ["a.status = 'submitted'", scopeAttempt.sql, scopeExam.sql];
            const params = [...scopeAttempt.params, ...scopeExam.params];
            if (req.query.exam_id) { where.push('a.exam_id = ?'); params.push(parseInt(req.query.exam_id, 10)); }
            if (req.query.from) { where.push('a.submitted_at >= ?'); params.push(`${req.query.from} 00:00:00`); }
            if (req.query.to) { where.push('a.submitted_at <= ?'); params.push(`${req.query.to} 23:59:59`); }

            const [rows] = await pool.query(`
                SELECT a.id, 'Mock' AS kind, s.name, s.roll_number, s.email, s.branch,
                       e.title AS test_title, a.score, a.max_score,
                       a.total_correct, a.total_wrong, a.total_answered, a.total_questions,
                       a.time_taken_seconds, a.violation_count, a.auto_submitted,
                       a.submitted_at AS created_at
                  FROM Exam_Attempts a
                  JOIN Students s ON s.id = a.student_id
                  JOIN Mock_Exams e ON e.id = a.exam_id
                 WHERE ${where.join(' AND ')}
                UNION ALL
                SELECT r.id, 'Legacy', s.name, s.roll_number, s.email, s.branch,
                       t.title, r.score, t.total_questions * 4,
                       NULL, NULL, NULL, t.total_questions,
                       r.time_taken_seconds, 0, 0, r.created_at
                  FROM Test_Results r
                  JOIN Students s ON s.id = r.student_id
                  JOIN Tests t ON t.id = r.test_id
                 WHERE ${legacyScope(req, 't.id').sql} AND ${scopeResult.sql}
                 ORDER BY created_at DESC
            `, [...params, ...scopeResult.params]);

            return sendWorkbook(res, {
                sheetName: 'Attempts',
                filename: `attempts_${stamp()}`,
                format,
                rows,
                columns: [
                    { header: 'Attempt ID', key: 'id', width: 11 },
                    { header: 'Kind', key: 'kind', width: 9 },
                    { header: 'Name', key: 'name', width: 26 },
                    { header: 'Roll No', key: 'roll_number', width: 14 },
                    { header: 'Email', key: 'email', width: 30 },
                    { header: 'Branch', key: 'branch', width: 16 },
                    { header: 'Exam', key: 'test_title', width: 40 },
                    { header: 'Score', key: 'score', width: 10 },
                    { header: 'Out Of', key: 'max_score', width: 10 },
                    { header: 'Score %', width: 10, map: r => (r.max_score ? Math.round((r.score / r.max_score) * 1000) / 10 : '') },
                    { header: 'Correct', key: 'total_correct', width: 9 },
                    { header: 'Wrong', key: 'total_wrong', width: 9 },
                    { header: 'Answered', key: 'total_answered', width: 10 },
                    { header: 'Questions', key: 'total_questions', width: 10 },
                    { header: 'Time (min)', width: 11, map: r => Math.round((r.time_taken_seconds || 0) / 60) },
                    { header: 'Violations', key: 'violation_count', width: 11 },
                    { header: 'Auto-Submitted', width: 15, map: r => yesNo(r.auto_submitted) },
                    { header: 'Submitted At', width: 18, map: r => fmtDateCell(r.created_at) }
                ]
            });
        }

        // ── Proctoring violations ─────────────────────────────────────────
        if (type === 'violations') {
            const scope = studentScope(req, 'v.student_id');
            const scopeTest = violationScope(req, 'v');
            const [rows] = await pool.query(`
                SELECT v.id, s.name, s.roll_number, s.email, s.branch,
                       COALESCE(t.title, e.title, '—') AS test_title,
                       v.violation_type, v.violation_count, v.auto_submitted, v.created_at
                  FROM Test_Violations v
                  JOIN Students s ON s.id = v.student_id
                  LEFT JOIN Tests t ON t.id = v.test_id
                  LEFT JOIN Exam_Attempts a ON a.id = v.attempt_id
                  LEFT JOIN Mock_Exams e ON e.id = a.exam_id
                 WHERE ${scope.sql} AND ${scopeTest.sql}
                 ORDER BY v.created_at DESC
            `, [...scope.params, ...scopeTest.params]);

            return sendWorkbook(res, {
                sheetName: 'Violations',
                filename: `violations_${stamp()}`,
                format,
                rows,
                columns: [
                    { header: 'ID', key: 'id', width: 8 },
                    { header: 'Name', key: 'name', width: 26 },
                    { header: 'Roll No', key: 'roll_number', width: 14 },
                    { header: 'Email', key: 'email', width: 30 },
                    { header: 'Branch', key: 'branch', width: 16 },
                    { header: 'Exam', key: 'test_title', width: 40 },
                    { header: 'Type', key: 'violation_type', width: 18 },
                    { header: 'Count', key: 'violation_count', width: 9 },
                    { header: 'Auto-Submitted', width: 15, map: r => yesNo(r.auto_submitted) },
                    { header: 'When', width: 18, map: r => fmtDateCell(r.created_at) }
                ]
            });
        }

        return res.status(400).json({ message: 'Unknown export type' });
    } catch (error) {
        console.error('Admin Export Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// ─── Tests list (for filter dropdowns) ───────────────────────────────────────

exports.getTestsList = async (req, res) => {
    try {
        const pool = await getPool;
        // Values are prefixed with the kind so getAttempts/getWarnings can tell a
        // legacy test id from a mock exam id (they're separate id spaces).
        const scopeExam = examScope(req, 'id');
        const [tests] = await pool.query(`
            SELECT CONCAT('legacy:', t.id) AS id, t.title FROM Tests t WHERE ${legacyScope(req, 't.id').sql}
            UNION ALL
            SELECT CONCAT('mock:', id) AS id, title FROM Mock_Exams WHERE is_active = 1 AND ${scopeExam.sql}
            ORDER BY title
        `, scopeExam.params);
        res.json({ tests });
    } catch (error) {
        console.error('Admin Tests List Error:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// Shared with companyMockController's results export.
exports.sendWorkbook = sendWorkbook;
