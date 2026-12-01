const getPool = require('../config/db');
const cm = require('../utils/companyMock');
const { renewSession } = require('../utils/session');

/**
 * demoController.js — "Try a test" in the admin console.
 *
 * An admin can sit any department mock or company mock exactly as a student
 * would (same exam page, clock, autosave, proctoring and grading) without being
 * on the roster. Demo attempts live in Demo_Attempts / Demo_Attempt_Questions,
 * which nothing else reads, so they never show up in any student list, figure,
 * results page, export or HOD view, and never lock a company mock for editing.
 *
 * Only the start is here; the attempt itself runs through mockController with
 * its demo store (see STORES there).
 */

function handleError(res, error, label) {
    if (error instanceof cm.UserError) {
        return res.status(error.status).json({ message: error.message, ...(error.details || {}) });
    }
    console.error(`${label} Error:`, error);
    return res.status(500).json({ message: 'Internal Server Error' });
}

const adminEmail = req => String(req.user.email || '').toLowerCase();

/**
 * GET /api/admin/demo/exams — every test an admin can try: the active
 * department mocks, and every company mock (inactive and not-yet-open ones too,
 * so a test can be checked before students see it). A company mock that draws
 * from each student's own department needs a paper chosen: `papers` lists the
 * department papers to pick from.
 */
exports.listExams = async (req, res) => {
    try {
        const pool = await getPool;
        const recipes = await cm.departmentRecipes(pool);
        const departmentPapers = [...recipes.keys()];

        const [exams] = await pool.query(
            `SELECT id, kind, code, title, total_questions, duration_minutes, is_active, question_source
               FROM Mock_Exams
              WHERE (kind = 'department' AND is_active = 1) OR kind = 'company'
              ORDER BY kind = 'company', title`
        );

        res.json({
            exams: exams.map(e => ({
                id: e.id,
                kind: e.kind,
                title: e.title,
                total_questions: e.total_questions,
                duration_minutes: e.duration_minutes,
                is_active: Boolean(e.is_active),
                papers: e.kind === 'company'
                    ? (e.question_source === cm.OWN ? departmentPapers : [e.question_source])
                    : []
            }))
        });
    } catch (error) {
        handleError(res, error, 'Demo Exams');
    }
};

/**
 * The paper for a demo of a company mock: the test's own saved paper for that
 * department, or, if none has been drawn yet (no student of that department is
 * on it), a fresh one drawn the same way but NOT saved, so a demo never changes
 * the test.
 */
async function companyPaper(pool, exam, paperKey, recipes) {
    const [saved] = await pool.query(
        `SELECT question_id, section_name, section_order, position
           FROM Company_Mock_Papers
          WHERE exam_id = ? AND paper_key = ?
          ORDER BY position`,
        [exam.id, paperKey]
    );
    if (saved.length) return saved;

    const recipe = recipes.get(paperKey);
    if (!recipe) throw new cm.UserError(`There is no active ${paperKey} department mock to build a paper from.`);
    return cm.drawPaper(pool, recipe, exam.total_questions);
}

/**
 * POST /api/admin/demo/start  { exam_id, paper_key? }
 * Draws a paper and opens a demo attempt. Starting a new demo discards this
 * admin's earlier ones, so the demo tables never grow.
 */
exports.start = async (req, res) => {
    let conn;
    try {
        const pool = await getPool;
        const examId = parseInt(req.body?.exam_id, 10);
        if (!examId) throw new cm.UserError('Choose a test to try.');

        const [[exam]] = await pool.query(
            'SELECT id, kind, department, title, total_questions, question_source FROM Mock_Exams WHERE id = ?',
            [examId]
        );
        if (!exam) throw new cm.UserError('Test not found.', 404);

        const recipes = await cm.departmentRecipes(pool);
        let paperKey = null;
        let rows;

        if (exam.kind === 'company') {
            paperKey = exam.question_source === cm.OWN
                ? String(req.body?.paper_key || '').trim().toUpperCase()
                : exam.question_source;
            if (!paperKey) throw new cm.UserError("Choose which department's paper to try.");
            if (exam.question_source === cm.OWN && !recipes.has(paperKey)) {
                throw new cm.UserError(`There is no ${paperKey} department paper.`);
            }
            // Same paper the students of that department sit, shuffled the same way.
            rows = cm.shufflePaper(await companyPaper(pool, exam, paperKey, recipes));
        } else {
            // A department mock draws a fresh paper from its own blueprint.
            const [sections] = await pool.query(
                'SELECT * FROM Mock_Exam_Sections WHERE exam_id = ? ORDER BY sort_order, id', [examId]
            );
            const total = sections.reduce((n, s) => n + Number(s.question_count || 0), 0);
            if (!total) throw new cm.UserError('This test has no sections configured.', 500);
            rows = await cm.drawPaper(pool, { exam, sections }, total);
        }
        if (!rows.length) throw new cm.UserError('This test has no questions yet.', 500);

        const [marks] = await pool.query(
            'SELECT id, marks FROM Question_Bank WHERE id IN (?)', [rows.map(r => r.question_id)]
        );
        const marksById = new Map(marks.map(m => [m.id, parseFloat(m.marks)]));
        const maxScore = rows.reduce((sum, r) => sum + (marksById.get(r.question_id) || 0), 0);

        conn = await pool.getConnection();
        await conn.beginTransaction();
        await conn.query('DELETE FROM Demo_Attempts WHERE admin_email = ?', [adminEmail(req)]);
        const [ins] = await conn.query(
            `INSERT INTO Demo_Attempts (admin_email, exam_id, paper_key, status, total_questions, max_score)
             VALUES (?, ?, ?, 'in_progress', ?, ?)`,
            [adminEmail(req), examId, paperKey, rows.length, maxScore]
        );
        const attemptId = ins.insertId;
        await conn.query(
            `INSERT INTO Demo_Attempt_Questions (attempt_id, question_id, section_name, section_order, position)
             VALUES ?`,
            [rows.map((r, i) => [attemptId, r.question_id, r.section_name, r.section_order, i + 1])]
        );
        await conn.commit();

        res.json({ attemptId, session_token: renewSession(req) });
    } catch (error) {
        if (conn) { try { await conn.rollback(); } catch { /* connection gone */ } }
        handleError(res, error, 'Demo Start');
    } finally {
        if (conn) conn.release();
    }
};
