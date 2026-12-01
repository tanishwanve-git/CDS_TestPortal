const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const companyMockController = require('../controllers/companyMockController');
const demoController = require('../controllers/demoController');
const mockController = require('../controllers/mockController');
const { consoleProtect, adminOnly } = require('../middlewares/adminMiddleware');

// Every route below is open to admins (ADMIN_EMAILS or console_admins) and to heads of department
// (department_heads). A HOD gets the same screens, but every query is scoped to
// the students of their own department(s) — see `req.access` in the controller.
// Routes that also carry `adminOnly` are closed to HODs entirely.

// Who is signed in, and what they can see
router.get('/me', consoleProtect, adminController.getMe);

// Overview
router.get('/overview', consoleProtect, adminController.getOverview);

// Students — roster-first compliance (includes students who never signed in)
router.get('/students', consoleProtect, adminController.getStudents);
router.get('/filter-options', consoleProtect, adminController.getFilterOptions);
router.get('/exam-coverage', consoleProtect, adminController.getExamCoverage);
// :studentId accepts a numeric Students.id or an email, so roster members with
// no Students row can still be opened.
router.get('/students/:studentId', consoleProtect, adminController.getStudentDetail);

// Allow list — the roster that gates sign-in
router.get('/allowlist', consoleProtect, adminController.getAllowlist);
router.post('/allowlist', consoleProtect, adminController.createAllowedStudent);
router.put('/allowlist/:id', consoleProtect, adminController.updateAllowedStudent);
router.delete('/allowlist/:id', consoleProtect, adminController.deleteAllowedStudent);

// Departments and their heads — admin only
router.get('/departments', consoleProtect, adminOnly, adminController.getDepartments);
router.post('/hods', consoleProtect, adminOnly, adminController.createHod);
router.put('/hods/:id', consoleProtect, adminOnly, adminController.updateHod);
router.delete('/hods/:id', consoleProtect, adminOnly, adminController.deleteHod);

// Console admins — admin only. ADMIN_EMAILS from .env are listed read-only.
router.get('/admins', consoleProtect, adminOnly, adminController.getAdmins);
router.post('/admins', consoleProtect, adminOnly, adminController.createAdmin);
router.put('/admins/:id', consoleProtect, adminOnly, adminController.updateAdmin);
router.delete('/admins/:id', consoleProtect, adminOnly, adminController.deleteAdmin);

// Company mock tests — admins create and manage them; a HOD sees the list and
// results of their own students, read-only. Fixed paths before '/:id'.
router.get('/company-mocks', consoleProtect, companyMockController.listCompanyMocks);
router.get('/company-mocks/defaults', consoleProtect, adminOnly, companyMockController.getDefaults);
router.post('/company-mocks/validate-rolls', consoleProtect, adminOnly, companyMockController.validateRolls);
router.post('/company-mocks', consoleProtect, adminOnly, companyMockController.createCompanyMock);
router.get('/company-mocks/:id', consoleProtect, companyMockController.getCompanyMock);
router.get('/company-mocks/:id/export', consoleProtect, companyMockController.exportCompanyMock);
router.put('/company-mocks/:id', consoleProtect, adminOnly, companyMockController.updateCompanyMock);
router.delete('/company-mocks/:id', consoleProtect, adminOnly, companyMockController.deleteCompanyMock);

// Try a test (demo mode) — admin only. A demo attempt runs through the same
// exam flow as a student's but is stored apart, so it never appears in any
// list, figure or export.
router.get('/demo/exams', consoleProtect, adminOnly, demoController.listExams);
router.post('/demo/start', consoleProtect, adminOnly, demoController.start);
router.get('/demo/attempt/:attemptId', consoleProtect, adminOnly, mockController.demo.getAttempt);
router.post('/demo/attempt/:attemptId/answer', consoleProtect, adminOnly, mockController.demo.saveAnswer);
router.post('/demo/attempt/:attemptId/violation', consoleProtect, adminOnly, mockController.demo.logViolation);
router.post('/demo/attempt/:attemptId/heartbeat', consoleProtect, adminOnly, mockController.demo.heartbeat);
router.post('/demo/attempt/:attemptId/submit', consoleProtect, adminOnly, mockController.demo.submitAttempt);

// Tests
router.get('/tests', consoleProtect, adminController.getTests);
router.get('/tests-list', consoleProtect, adminController.getTestsList);

// Attempts
router.get('/attempts', consoleProtect, adminController.getAttempts);
router.get('/attempts/:resultId', consoleProtect, adminController.getAttemptDetail);

// Warnings / Violations
router.get('/warnings', consoleProtect, adminController.getWarnings);

// Questions analytics
router.get('/questions', consoleProtect, adminController.getQuestions);
router.get('/questions/:id', consoleProtect, adminController.getQuestionDetail);

// Export — xlsx by default, ?format=csv for the flat file.
// Types: roster | matrix | coverage | attempts | violations
router.get('/export/:type', consoleProtect, adminController.exportData);

module.exports = router;
