import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { one } from '../db.js';
import { audit, ensure, uuid, text, pageQuery, partialFields } from '../http.js';
import { requireCourseAccess, webUrl } from './courses.js';
import { reviseAttemptScore } from './result-revisions.js';
import { resultsReleaseAt, resultsReleased } from './result-release.js';

const identifier = z.string().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/).refine(value => !['__proto__', 'constructor', 'prototype'].includes(value));
const answer = z.union([identifier, z.record(identifier, z.boolean()), z.null()]);
const answerSheet = z.record(identifier, answer).refine(value => Object.keys(value).length <= 500, 'Too many answers');
// Random per exam tab: lets the server tell a tab retrying its own lost save from a second tab.
const clientId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);
// Drafts may be saved half-written; `isQuestionComplete` gates publication.
const questionSchema = z.object({
  id: identifier, type: z.enum(['sba', 'mtf']), stem: z.string().trim().max(10000).default(''), imageUrl: z.union([webUrl, z.literal('')]).default(''),
  options: z.array(z.object({ id: identifier, text: z.string().trim().max(2000).default('') }).strict()).min(2).max(10),
  correctAnswer: z.union([identifier, z.record(identifier, z.boolean())]).nullable().default(null),
  explanation: z.string().max(10000).default(''), marks: z.number().positive().max(100).default(1),
}).strict().superRefine((question, context) => {
  const ids = question.options.map(option => option.id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', message: 'Option IDs must be unique', path: ['options'] });
  if (question.correctAnswer === null) return;
  const valid = question.type === 'sba'
    ? typeof question.correctAnswer === 'string' && ids.includes(question.correctAnswer)
    : typeof question.correctAnswer === 'object' && Object.keys(question.correctAnswer).every(id => ids.includes(id));
  if (!valid) context.addIssue({ code: 'custom', message: 'The answer key must reference this question\'s options', path: ['correctAnswer'] });
});

export function isQuestionComplete(question) {
  if (!question.stem || question.options.some(option => !option.text)) return false;
  if (question.type === 'sba') return typeof question.correctAnswer === 'string';
  return typeof question.correctAnswer === 'object' && question.correctAnswer !== null && question.options.every(option => typeof question.correctAnswer[option.id] === 'boolean');
}

const examFields = z.object({
  courseId: uuid, title: text, type: z.enum(['live', 'mock', 'practice']).default('practice'),
  questionType: z.enum(['sba', 'mtf', 'mixed']).default('sba'),
  durationMinutes: z.number().int().min(1).max(600), negativeMarking: z.number().min(0).max(1000).multipleOf(0.001).default(0),
  passMark: z.number().min(0).max(100).multipleOf(0.001).default(70),
  targetQuestionCount: z.number().int().min(0).max(500).default(0), marksPerQuestion: z.number().min(0).max(100).multipleOf(0.001).optional(),
  scheduledAt: z.string().datetime({ offset: true }), closesAt: z.string().datetime({ offset: true }).nullable().default(null),
  resultsAt: z.string().datetime({ offset: true }).nullable().default(null), isPublished: z.boolean().default(false),
  // One marks value per question type: every SBA question carries sbaMarks, every MCQ statement mtfMarks.
  sbaMarks: z.number().positive().max(100).multipleOf(0.001).optional(), mtfMarks: z.number().positive().max(100).multipleOf(0.001).optional(),
  // Group penalty per question type: every full group of `size` wrong answers cuts `penalty`% of the total marks. Size 0 = off.
  sbaGroupSize: z.number().int().min(0).max(500).default(0), sbaGroupPenalty: z.number().min(0).max(100).multipleOf(0.001).default(0),
  mtfGroupSize: z.number().int().min(0).max(500).default(0), mtfGroupPenalty: z.number().min(0).max(100).multipleOf(0.001).default(0),
  questions: z.array(questionSchema).max(500).default([]),
}).strict();
/** The only exam settings an admin may still change after a student has started the exam. */
const RESCHEDULE_FIELDS = ['closesAt', 'resultsAt'];
const DEFAULT_TYPE_MARKS = { sba: 2, mtf: 0.4 };

/**
 * Marks are set once per question type, not per question. Each type's value comes from the request when it
 * names one (or, for the exam's own type, an exam-wide marksPerQuestion), else from the first question of that
 * type it sends (a client still writing marks on questions), else from what the exam already has; it is then
 * written onto every question of that type, so grading, which reads each question's marks, always agrees with
 * the exam's settings. marks_per_question mirrors the value for the exam's own question type.
 */
function applyTypeMarks(input, body) {
  for (const [type, field] of [['sba', 'sbaMarks'], ['mtf', 'mtfMarks']]) {
    const examWide = input.questionType === type && body.marksPerQuestion > 0 ? body.marksPerQuestion : undefined;
    const sent = body.questions?.find(question => question.type === type)?.marks;
    input[field] = body[field] ?? examWide ?? sent ?? input[field] ?? DEFAULT_TYPE_MARKS[type];
  }
  input.questions = input.questions.map(question => ({ ...question, marks: question.type === 'mtf' ? input.mtfMarks : input.sbaMarks }));
  if (input.questionType !== 'mixed') input.marksPerQuestion = input.questionType === 'mtf' ? input.mtfMarks : input.sbaMarks;
  else input.marksPerQuestion ??= 1;
}

function totalMarks(questions) {
  return Math.round(questions.reduce((total, question) => total + question.marks * (question.type === 'mtf' ? question.options.length : 1), 0) * 1000) / 1000;
}

export function validatePublication(input, bounds) {
  if (!input.isPublished) return;
  ensure(input.questions.length === input.targetQuestionCount, 400, 'QUESTION_COUNT_MISMATCH', 'The paper must contain exactly the target number of questions.');
  if (input.questionType !== 'mixed') return;

  // The creator may add MCQ and SBA questions in any order; the student's paper is arranged when the attempt starts.
  const optionCountByType = new Map();
  const marksByType = new Map();
  for (const question of input.questions) {
    const expectedOptionCount = optionCountByType.get(question.type);
    if (expectedOptionCount === undefined) optionCountByType.set(question.type, question.options.length);
    else ensure(question.options.length === expectedOptionCount, 400, 'MIXED_OPTION_COUNT_MISMATCH', 'Every question of the same type must offer the same number of options.');

    const expectedMarks = marksByType.get(question.type);
    if (expectedMarks === undefined) marksByType.set(question.type, question.marks);
    else ensure(question.marks === expectedMarks, 400, 'MIXED_MARKS_MISMATCH', 'Every question of the same type must carry the same marks.');
  }

  validateMixedBounds(input, bounds);
}

/** The course's allowed deduction and pass-mark range for its mixed exams. Checked on every save, not only on publish. */
export function validateMixedBounds(input, bounds) {
  ensure(input.negativeMarking >= bounds.negativeMarkingMin && input.negativeMarking <= bounds.negativeMarkingMax, 400, 'NEGATIVE_MARKING_OUT_OF_RANGE', `Deduction for this course must be between ${bounds.negativeMarkingMin}% and ${bounds.negativeMarkingMax}%.`);
  ensure(input.passMark >= bounds.passMarkMin && input.passMark <= bounds.passMarkMax, 400, 'PASS_MARK_OUT_OF_RANGE', `Pass mark for this course must be between ${bounds.passMarkMin}% and ${bounds.passMarkMax}%.`);
}

/**
 * The order a student sees a mixed paper in: all MCQ (multiple true/false) questions first, then all SBA, each block
 * shuffled. Creators add questions in any order, so this is where the paper is organised. Other papers keep their order.
 */
export function arrangePaper(questions, questionType) {
  if (questionType !== 'mixed') return questions;
  const shuffle = list => {
    const copy = [...list];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const swap = randomInt(index + 1);
      [copy[index], copy[swap]] = [copy[swap], copy[index]];
    }
    return copy;
  };
  return [...shuffle(questions.filter(question => question.type === 'mtf')), ...shuffle(questions.filter(question => question.type !== 'mtf'))];
}

export function validateAnswers(questions, answers) {
  const lookup = new Map(questions.map(question => [question.id, question]));
  for (const [questionId, value] of Object.entries(answers)) {
    const question = lookup.get(questionId);
    ensure(question, 400, 'INVALID_ANSWER', 'Answer references an unknown question.');
    if (value === null) continue;
    const ids = question.options.map(option => option.id);
    const valid = question.type === 'sba' ? typeof value === 'string' && ids.includes(value)
      : typeof value === 'object' && Object.entries(value).every(([id, selected]) => ids.includes(id) && typeof selected === 'boolean');
    ensure(valid, 400, 'INVALID_ANSWER', 'Answer does not match the question options.');
  }
}

/** Marks cut by the group rules: per type, every full group of `size` wrong answers costs `penalty`% of the total marks. */
function groupDeduction(paper, wrongByType, maximum) {
  let cut = 0;
  for (const type of ['sba', 'mtf']) {
    const rule = paper.groupPenalty?.[type];
    if (rule?.size > 0 && rule.penalty > 0) cut += Math.floor(wrongByType[type] / rule.size) * maximum * rule.penalty / 100;
  }
  return Math.round(cut * 1000) / 1000;
}

export function gradePaper(paper, answers) {
  let score = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let skippedCount = 0;
  const wrongByType = { sba: 0, mtf: 0 };
  for (const question of paper.questions) {
    const response = answers[question.id];
    const units = question.type === 'sba' ? [[response, question.correctAnswer]] : question.options.map(option => [response?.[option.id], question.correctAnswer[option.id]]);
    for (const [selected, correct] of units) {
      if (selected === undefined || selected === null) skippedCount += 1;
      else if (selected === correct) { correctCount += 1; score += question.marks; }
      else { wrongCount += 1; wrongByType[question.type] += 1; score -= question.marks * (paper.negativeMarking ?? 0) / 100; }
    }
  }
  const maximum = totalMarks(paper.questions);
  const groupPenalty = groupDeduction(paper, wrongByType, maximum);
  score = Math.max(0, Math.round((score - groupPenalty) * 1000) / 1000);
  const passMark = paper.passMark ?? 70;
  // groupPenalty only appears when a group rule actually cut marks, so other results keep their shape.
  return { score, totalMarks: maximum, correctCount, wrongCount, skippedCount, ...(groupPenalty > 0 ? { groupPenalty } : {}), passMark, passed: maximum > 0 && score * 100 >= maximum * passMark };
}

// Everything about an exam except its (large) question list, for the hot paths that never look at questions.
const EXAM_LIGHT_COLUMNS = 'id,course_id,title,type,question_type,duration_minutes,negative_marking,scheduled_at,closes_at,results_at,is_published,created_at,target_question_count,marks_per_question,sba_marks,mtf_marks,sba_group_size,sba_group_penalty,mtf_group_size,mtf_group_penalty,pass_mark';
// Likewise for an attempt: `paper` is a full copy of the exam and is only fetched when a question is actually needed.
const ATTEMPT_LIGHT_COLUMNS = 'id,user_id,exam_id,answers,started_at,ends_at,submitted_at,result,version,auto_finalized,last_client';

/** Question count, completeness and total marks, from the questions when loaded or from SQL aggregates when they were left out. */
function questionSummary(row) {
  if (row.questions) return { count: row.questions.length, complete: row.questions.filter(isQuestionComplete).length, total: totalMarks(row.questions) };
  return { count: row.question_count, complete: row.question_count, total: Number(row.total_marks) }; // only published (hence complete) exams are listed this way
}

// A paper never changes once an attempt has started, so the little autosave needs from it (question ids, types, option ids) is
// kept in memory instead of re-reading and re-parsing the whole copy on every answer.
const paperShapes = new Map();
async function paperShape(transaction, attemptId) {
  const known = paperShapes.get(attemptId);
  if (known) {
    paperShapes.delete(attemptId);
    paperShapes.set(attemptId, known); // keep recently used entries last
    return known;
  }
  const { paper } = await one(transaction, 'SELECT paper FROM exam_attempts WHERE id=$1', [attemptId]);
  const shape = paper.questions.map(question => ({ id: question.id, type: question.type, options: question.options.map(option => ({ id: option.id })) }));
  paperShapes.set(attemptId, shape);
  if (paperShapes.size > 1000) paperShapes.delete(paperShapes.keys().next().value);
  return shape;
}

/** When a live exam's shared clock stops (opening + duration); Infinity for practice and mock, whose timers are per student. */
function liveEnd(row) {
  return row.type === 'live' ? new Date(row.scheduled_at).getTime() + row.duration_minutes * 60000 : Infinity;
}

function examDto(row) {
  const now = Date.now();
  const summary = questionSummary(row);
  const windowEnd = Math.min(row.closes_at ? new Date(row.closes_at).getTime() : Infinity, liveEnd(row));
  const status = !row.is_published ? 'draft' : row.submitted_at ? 'submitted' : new Date(row.scheduled_at).getTime() > now ? 'upcoming'
    : windowEnd <= now ? 'published' : 'running';
  return { id: row.id, courseId: row.course_id, courseTitle: row.course_title, courseName: row.course_title,
    title: row.title, type: row.type, questionType: row.question_type, status, isPublished: row.is_published,
    durationMinutes: row.duration_minutes, negativeMarking: Number(row.negative_marking), passMark: Number(row.pass_mark),
    marksPerQuestion: Number(row.marks_per_question ?? 1), sbaMarks: Number(row.sba_marks ?? 2), mtfMarks: Number(row.mtf_marks ?? 0.4),
    sbaGroupSize: row.sba_group_size ?? 0, sbaGroupPenalty: Number(row.sba_group_penalty ?? 0),
    mtfGroupSize: row.mtf_group_size ?? 0, mtfGroupPenalty: Number(row.mtf_group_penalty ?? 0),
    targetQuestionCount: row.target_question_count ?? 0,
    scheduledAt: row.scheduled_at, closesAt: row.closes_at, resultsAt: row.results_at, resultsReleaseAt: resultsReleaseAt(row),
    questionCount: summary.count, completeQuestionCount: summary.complete, totalMarks: summary.total };
}

function publicPaper(attempt, exam) {
  return { ...examDto(exam), endsAt: attempt.ends_at, serverNow: new Date().toISOString(), answers: attempt.answers, version: attempt.version,
    durationMinutes: attempt.paper.durationMinutes, negativeMarking: attempt.paper.negativeMarking, passMark: attempt.paper.passMark,
    totalMarks: totalMarks(attempt.paper.questions),
    questions: attempt.paper.questions.map(question => ({ id: question.id, type: question.type, stem: question.stem, imageUrl: question.imageUrl ?? '', options: question.options, marks: question.marks })) };
}

// `auto` marks a finalization that did not incorporate a confirmed final
// snapshot from the student (the expiry sweep, a passive result-view finalize,
// or a /submit call that itself arrived after the deadline) so callers can
// tell the student their last change may not be included, instead of treating
// it identically to a normal on-time submission.
async function finalize(transaction, attempt, auto = false) {
  if (attempt.submitted_at) return attempt;
  return one(transaction, 'UPDATE exam_attempts SET submitted_at=now(),auto_finalized=$3,result=$2 WHERE id=$1 RETURNING *', [attempt.id, JSON.stringify(gradePaper(attempt.paper, attempt.answers)), auto]);
}

async function examPositions(transaction, exam, userId, limit = 10, offset = 0) {
  const standings = await one(transaction, `WITH participants AS (
    SELECT a.user_id,a.result,a.submitted_at,u.full_name FROM exam_attempts a JOIN users u ON u.id=a.user_id
    WHERE a.exam_id=$1 AND u.role='student'
  ), ranked AS (
    SELECT user_id,full_name,result,
      rank() OVER (ORDER BY (result->>'score')::numeric DESC)::int AS rank,
      count(*) OVER (PARTITION BY (result->>'score')::numeric)::int AS tied_count
    FROM participants WHERE submitted_at IS NOT NULL AND result IS NOT NULL
  ), entries AS (
    SELECT user_id,rank,jsonb_build_object(
      'userId', user_id, 'rank',rank,'name',full_name,'score',(result->>'score')::numeric,
      'totalMarks',(result->>'totalMarks')::numeric,'passed',(result->>'passed')::boolean,
      'tied',tied_count>1,'isMe',user_id=$2::uuid
    ) AS entry FROM ranked
  ), page AS (
    SELECT * FROM entries ORDER BY rank,user_id LIMIT $3 OFFSET $4
  )
  SELECT (SELECT count(*)::int FROM ranked) AS participants,
    (SELECT count(*)::int FROM participants WHERE submitted_at IS NULL) AS pending,
    (SELECT max((result->>'score')::numeric) FROM ranked) AS highest_score,
    (SELECT round(avg((result->>'score')::numeric),3) FROM ranked) AS average_score,
    (SELECT entry FROM entries WHERE user_id=$2::uuid) AS me,
    COALESCE((SELECT jsonb_agg(entry ORDER BY rank,user_id) FROM page),'[]'::jsonb) AS items`,
  [exam.id, userId, limit, offset]);
  return { exam: examDto(exam), participants: standings.participants, pending: standings.pending,
    highestScore: standings.highest_score === null ? null : Number(standings.highest_score),
    averageScore: standings.average_score === null ? null : Number(standings.average_score),
    me: standings.me, items: standings.items, limit, offset,
    provisional: !exam.closes_at || new Date(exam.closes_at).getTime() > Date.now() || standings.pending > 0 };
}

export function examRoutes(route, database) {
  async function list(request, courseId) {
    return (await database.query(`SELECT ${EXAM_LIGHT_COLUMNS.split(',').map(column => `x.${column}`).join(',')},
      jsonb_array_length(x.questions) AS question_count,
      (SELECT COALESCE(round(sum((q->>'marks')::numeric*CASE WHEN q->>'type'='mtf' THEN jsonb_array_length(q->'options') ELSE 1 END),3),0) FROM jsonb_array_elements(x.questions) q) AS total_marks,
      c.title AS course_title,a.submitted_at FROM exams x JOIN courses c ON c.id=x.course_id
      LEFT JOIN exam_attempts a ON a.exam_id=x.id AND a.user_id=$1
      WHERE x.is_published AND ($2::uuid IS NULL OR x.course_id=$2) AND
      ($3::boolean OR EXISTS(SELECT 1 FROM enrollments e WHERE e.user_id=$1 AND e.course_id=x.course_id AND e.status='active' AND e.expires_at>now()))
      ORDER BY x.scheduled_at DESC,x.id LIMIT $4 OFFSET $5`, [request.auth.user_id, courseId || null, request.auth.role === 'admin', request.query.limit || 50, request.query.offset || 0])).rows.map(examDto);
  }
  route('GET', '/exams', { auth: 'active', query: pageQuery }, request => list(request));
  route('GET', '/me/exams', { auth: 'active', query: pageQuery }, request => list(request));
  route('GET', '/courses/:slug/exams', { auth: 'active', query: pageQuery }, async request => {
    const course = await one(database, 'SELECT id FROM courses WHERE slug=$1', [request.params.slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    await requireCourseAccess(database, request.auth, course.id);
    return list(request, course.id);
  });

  async function loadExam(transaction, request, { questions = true } = {}) {
    const exam = await one(transaction, `SELECT ${questions ? '*' : EXAM_LIGHT_COLUMNS} FROM exams WHERE id=$1 AND is_published FOR SHARE`, [request.params.id]);
    ensure(exam, 404, 'EXAM_NOT_FOUND', 'Exam not found.');
    await requireCourseAccess(transaction, request.auth, exam.course_id);
    return exam;
  }
  route('POST', '/exams/:id/start', { auth: 'active' }, async request => database.transaction(async transaction => {
    await transaction.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [request.auth.user_id]);
    const exam = await loadExam(transaction, request);
    const existing = await one(transaction, 'SELECT * FROM exam_attempts WHERE user_id=$1 AND exam_id=$2 FOR UPDATE', [request.auth.user_id, exam.id]);
    if (existing) {
      ensure(!existing.submitted_at, 409, 'ALREADY_SUBMITTED', 'This exam has already been submitted.');
      return publicPaper(existing, exam);
    }
    ensure(new Date(exam.scheduled_at).getTime() <= Date.now(), 409, 'EXAM_NOT_STARTED', 'This exam has not started.');
    ensure(!exam.closes_at || new Date(exam.closes_at).getTime() > Date.now(), 409, 'EXAM_CLOSED', 'This exam is closed.');
    // Practice and mock: each student's timer starts when they start. Live: one shared clock, so the paper ends at the same
    // moment for everyone and a late joiner gets only what is left of it.
    const sharedEnd = liveEnd(exam);
    ensure(sharedEnd > Date.now(), 409, 'EXAM_CLOSED', 'This live exam has already ended.');
    const deadline = new Date(Math.min(sharedEnd === Infinity ? Date.now() + exam.duration_minutes * 60000 : sharedEnd, exam.closes_at ? new Date(exam.closes_at).getTime() : Infinity));
    const paper = { questions: arrangePaper(exam.questions, exam.question_type), negativeMarking: Number(exam.negative_marking), passMark: Number(exam.pass_mark), durationMinutes: exam.duration_minutes,
      groupPenalty: { sba: { size: exam.sba_group_size ?? 0, penalty: Number(exam.sba_group_penalty ?? 0) }, mtf: { size: exam.mtf_group_size ?? 0, penalty: Number(exam.mtf_group_penalty ?? 0) } } };
    const attempt = await one(transaction, 'INSERT INTO exam_attempts(user_id,exam_id,paper,ends_at) VALUES ($1,$2,$3,$4) RETURNING *', [request.auth.user_id, exam.id, JSON.stringify(paper), deadline]);
    return publicPaper(attempt, exam);
  }));
  route('GET', '/exams/:id', { auth: 'active' }, async request => database.transaction(async transaction => {
    const exam = await loadExam(transaction, request);
    const attempt = await one(transaction, 'SELECT * FROM exam_attempts WHERE user_id=$1 AND exam_id=$2', [request.auth.user_id, exam.id]);
    ensure(attempt, 409, 'ATTEMPT_REQUIRED', 'Start the exam before requesting the paper.');
    return publicPaper(attempt, exam);
  }));
  route('POST', '/exams/:id/answers', { auth: 'active', body: z.object({ questionId: identifier, answer, version: z.number().int().min(0), clientId: clientId.optional() }).strict() }, async request => {
    const result = await database.transaction(async transaction => {
      const exam = await loadExam(transaction, request, { questions: false });
      const attempt = await one(transaction, `SELECT ${ATTEMPT_LIGHT_COLUMNS} FROM exam_attempts WHERE user_id=$1 AND exam_id=$2 FOR UPDATE`, [request.auth.user_id, exam.id]);
      ensure(attempt, 409, 'ATTEMPT_REQUIRED', 'Start the exam before saving answers.');
      ensure(!attempt.submitted_at, 409, 'ALREADY_SUBMITTED', 'This exam has already been submitted.');
      // Autosave never finalizes on its own: only /submit (or the expiry
      // sweep, for attempts nobody submits) decides the final snapshot. If
      // This races /submit (which handles finalization). A 60-second grace period
      // prevents clock skew from rejecting valid last-second autosaves.
      if (new Date(attempt.ends_at).getTime() + 60000 <= Date.now()) return false;
      const update = { [request.body.questionId]: request.body.answer };
      validateAnswers(await paperShape(transaction, attempt.id), update);
      // A stale version is fine when this same tab wrote last: its previous response was simply lost.
      const saved = await one(transaction, `UPDATE exam_attempts SET answers=answers || $2::jsonb,version=version+1,last_client=COALESCE($4,last_client)
        WHERE id=$1 AND (version=$3 OR ($4::text IS NOT NULL AND last_client=$4)) RETURNING version`, [attempt.id, JSON.stringify(update), request.body.version, request.body.clientId ?? null]);
      ensure(saved, 409, 'ATTEMPT_VERSION_CONFLICT', 'This exam was updated in another tab. Reload the latest answers before saving.');
      return saved.version;
    });
    ensure(result, 409, 'EXAM_DEADLINE_PASSED', 'The deadline has passed. Saved answers were submitted.');
    return { ok: true, version: result };
  });
  route('POST', '/exams/:id/submit', { auth: 'active', body: z.object({ answers: answerSheet.default({}), version: z.number().int().min(0).optional(), clientId: clientId.optional() }).strict() }, async request => database.transaction(async transaction => {
    const exam = await loadExam(transaction, request, { questions: false });
    let attempt = await one(transaction, 'SELECT * FROM exam_attempts WHERE user_id=$1 AND exam_id=$2 FOR UPDATE', [request.auth.user_id, exam.id]);
    ensure(attempt, 409, 'ATTEMPT_REQUIRED', 'Start the exam before submitting.');
    // Submitting must never be blocked by a version mismatch: the deadline is final. When the snapshot
    // is not built on the latest saved state (another tab wrote since), answers already on the server
    // win and the snapshot only fills the gaps, so a stale tab cannot overwrite newer answers.
    const snapshotIsCurrent = request.body.version === attempt.version || (request.body.clientId !== undefined && request.body.clientId === attempt.last_client);
    // Whether THIS request's complete snapshot is what gets graded. False
    // means the deadline had already passed when the server received it (this
    // call, a prior late one, or the expiry sweep) -- graded from whatever was
    // last autosaved instead. auto_finalized on the returned row carries that
    // fact through so the response never claims a normal, on-time submission
    // when the student's final answers were actually discarded. A 60-second
    // grace period accommodates client clock skew and network latency.
    const answersApplied = !attempt.submitted_at && new Date(attempt.ends_at).getTime() + 60000 > Date.now();
    if (answersApplied) {
      validateAnswers(attempt.paper.questions, request.body.answers);
      attempt = await one(transaction, `UPDATE exam_attempts SET answers=${snapshotIsCurrent ? 'answers || $2::jsonb' : '$2::jsonb || answers'} WHERE id=$1 RETURNING *`, [attempt.id, JSON.stringify(request.body.answers)]);
    }
    attempt = await finalize(transaction, attempt, !answersApplied);
    const released = resultsReleased(exam);
    return { examId: exam.id, submittedAt: attempt.submitted_at, resultsAvailable: released,
      lateSubmission: Boolean(attempt.auto_finalized), ...(released ? attempt.result : {}) };
  }));
  route('GET', '/exams/:id/result', { auth: 'active' }, async request => database.transaction(async transaction => {
    const exam = await loadExam(transaction, request);
    let attempt = await one(transaction, 'SELECT * FROM exam_attempts WHERE user_id=$1 AND exam_id=$2 FOR UPDATE', [request.auth.user_id, exam.id]);
    ensure(attempt, 404, 'RESULT_NOT_FOUND', 'No attempt was found.');
    if (!attempt.submitted_at && new Date(attempt.ends_at).getTime() <= Date.now()) attempt = await finalize(transaction, attempt, true);
    ensure(attempt.submitted_at, 409, 'NOT_SUBMITTED', 'Submit this exam before viewing the result.');
    ensure(resultsReleased(exam), 403, 'RESULTS_NOT_RELEASED', 'Results have not been released yet.');
    const positions = await examPositions(transaction, exam, request.auth.user_id, 1);
    return { examId: exam.id, ...attempt.result, rank: positions.me?.rank ?? null, participants: positions.participants,
      tied: positions.me?.tied ?? false, provisional: positions.provisional, submittedAt: attempt.submitted_at,
      review: attempt.paper.questions.map(question => ({ ...question, yourAnswer: attempt.answers[question.id] ?? null })) };
  }));

  route('GET', '/exams/:id/positions', { auth: 'active', query: pageQuery }, async request => database.transaction(async transaction => {
    const exam = await loadExam(transaction, request);
    ensure(resultsReleased(exam), 403, 'RESULTS_NOT_RELEASED', 'Results have not been released yet.');
    return examPositions(transaction, exam, request.auth.user_id, request.query.limit, request.query.offset);
  }));

  route('GET', '/admin/exams', { auth: 'admin', query: pageQuery.extend({ courseId: uuid.optional(), type: z.enum(['sba', 'mtf', 'mixed', 'ALL']).optional() }) }, async request => (await database.query(`SELECT x.*,c.title AS course_title FROM exams x JOIN courses c ON c.id=x.course_id
    WHERE ($1::uuid IS NULL OR x.course_id=$1) AND ($2::text IS NULL OR $2='ALL' OR x.question_type=$2) ORDER BY x.scheduled_at DESC,x.id LIMIT $3 OFFSET $4`, [request.query.courseId || null, request.query.type || null, request.query.limit, request.query.offset])).rows.map(examDto));
  route('GET', '/admin/exams/:id', { auth: 'admin' }, async request => {
    const exam = await one(database, 'SELECT x.*,c.title AS course_title,(SELECT count(*)::int FROM exam_attempts a WHERE a.exam_id=x.id) AS attempt_count FROM exams x JOIN courses c ON c.id=x.course_id WHERE x.id=$1', [request.params.id]);
    ensure(exam, 404, 'NOT_FOUND', 'Exam not found.');
    return { ...examDto(exam), questions: exam.questions, attemptCount: exam.attempt_count };
  });

  route('GET', '/admin/exams/:id/positions', { auth: 'admin', query: pageQuery }, async request => database.transaction(async transaction => {
    const exam = await one(transaction, 'SELECT * FROM exams WHERE id=$1', [request.params.id]);
    ensure(exam, 404, 'NOT_FOUND', 'Exam not found.');
    return examPositions(transaction, exam, request.auth.user_id, request.query.limit, request.query.offset);
  }));

  route('PATCH', '/admin/exams/:id/attempts/:userId', { auth: 'admin', body: z.object({ score: z.number().finite().min(0), revisionReason: z.string().trim().min(1).max(2000) }).strict() }, async request => database.transaction(async transaction => {
    const attempt = await one(transaction, 'SELECT * FROM exam_attempts WHERE exam_id=$1 AND user_id=$2 FOR UPDATE', [request.params.id, request.params.userId]);
    const result = await reviseAttemptScore(transaction, { attempt, examId: request.params.id, adminId: request.auth.user_id, ...request.body });
    return { ok: true, result };
  }));
  async function saveExam(request, creating) {
    return database.transaction(async transaction => {
      const existing = creating ? null : await one(transaction, 'SELECT * FROM exams WHERE id=$1 FOR UPDATE', [request.params.id]);
      let attempted = false;
      if (!creating) {
        ensure(existing, 404, 'NOT_FOUND', 'Exam not found.');
        attempted = Boolean(await one(transaction, 'SELECT id FROM exam_attempts WHERE exam_id=$1 LIMIT 1', [existing.id]));
        // Once a student has started, the paper and its marking are frozen; only the schedule may still move.
        ensure(!attempted || Object.keys(request.body).every(key => RESCHEDULE_FIELDS.includes(key)), 409, 'EXAM_LOCKED',
          'Students have already started this exam, so only its closing time and result release time can change. Create a new exam for a revised paper.');
      }
      const previous = existing ? { courseId: existing.course_id, title: existing.title, type: existing.type, questionType: existing.question_type,
        durationMinutes: existing.duration_minutes, negativeMarking: Number(existing.negative_marking), passMark: Number(existing.pass_mark),
        targetQuestionCount: existing.target_question_count, marksPerQuestion: Number(existing.marks_per_question),
        sbaMarks: Number(existing.sba_marks), mtfMarks: Number(existing.mtf_marks),
        sbaGroupSize: existing.sba_group_size, sbaGroupPenalty: Number(existing.sba_group_penalty),
        mtfGroupSize: existing.mtf_group_size, mtfGroupPenalty: Number(existing.mtf_group_penalty),
        scheduledAt: new Date(existing.scheduled_at).toISOString(), closesAt: existing.closes_at ? new Date(existing.closes_at).toISOString() : null,
        resultsAt: existing.results_at ? new Date(existing.results_at).toISOString() : null, isPublished: existing.is_published, questions: existing.questions } : {};
      const input = examFields.parse({ ...previous, ...request.body });
      if (attempted) await validateReschedule(transaction, existing, input);
      else {
        applyTypeMarks(input, request.body);
        await validatePaper(transaction, input);
      }
      ensure(!input.closesAt || new Date(input.closesAt) > new Date(input.scheduledAt), 400, 'INVALID_SCHEDULE', 'Closing time must follow the start.');
      ensure(input.type === 'practice' || input.closesAt, 400, 'CLOSING_TIME_REQUIRED', 'Timed exams require a closing time.');
      ensure(!input.resultsAt || !input.closesAt || new Date(input.resultsAt) >= new Date(input.closesAt), 400, 'INVALID_RESULTS_RELEASE', 'Results cannot be released before the exam closes.');
      // Without a closing time (practice papers) the opening time is the earliest results can appear.
      ensure(!input.resultsAt || new Date(input.resultsAt) >= new Date(input.scheduledAt), 400, 'INVALID_RESULTS_RELEASE', 'Results cannot be released before the exam starts.');
      const values = [input.courseId, input.title, input.type, input.questionType, input.durationMinutes, input.negativeMarking, input.scheduledAt, input.closesAt, input.resultsAt, input.isPublished, JSON.stringify(input.questions), input.targetQuestionCount, input.marksPerQuestion, input.passMark, input.sbaMarks, input.mtfMarks, input.sbaGroupSize, input.sbaGroupPenalty, input.mtfGroupSize, input.mtfGroupPenalty];
      const columns = ['course_id', 'title', 'type', 'question_type', 'duration_minutes', 'negative_marking', 'scheduled_at', 'closes_at', 'results_at', 'is_published', 'questions', 'target_question_count', 'marks_per_question', 'pass_mark', 'sba_marks', 'mtf_marks', 'sba_group_size', 'sba_group_penalty', 'mtf_group_size', 'mtf_group_penalty'];
      const exam = creating
        ? await one(transaction, `INSERT INTO exams(${columns.join(',')}) VALUES (${values.map((value, index) => `$${index + 1}`).join(',')}) RETURNING *`, values)
        : await one(transaction, `UPDATE exams SET ${columns.map((column, index) => `${column}=$${index + 1}`).join(',')} WHERE id=$${values.length + 1} RETURNING *`, [...values, existing.id]);
      await audit(transaction, request.auth.user_id, attempted ? 'exam.rescheduled' : `exam.${creating ? 'created' : 'updated'}`, exam.id,
        attempted ? { closesAt: [previous.closesAt, input.closesAt], resultsAt: [previous.resultsAt, input.resultsAt] } : {});
      return { ...examDto(exam), questions: exam.questions };
    });
  }

  async function validatePaper(transaction, input) {
    for (const [label, size, penalty] of [['SBA', input.sbaGroupSize, input.sbaGroupPenalty], ['MCQ', input.mtfGroupSize, input.mtfGroupPenalty]]) {
      ensure((size > 0) === (penalty > 0), 400, 'INVALID_GROUP_PENALTY',
        `${label} group penalty needs both a group size and a percentage, or neither.`);
    }
    ensure(new Set(input.questions.map(question => question.id)).size === input.questions.length, 400, 'DUPLICATE_QUESTION', 'Question IDs must be unique.');
    ensure(!input.targetQuestionCount || input.questions.length <= input.targetQuestionCount, 400, 'TOO_MANY_QUESTIONS',
      `This paper has ${input.questions.length} questions but the target is ${input.targetQuestionCount}. Delete the extra questions or raise the target.`);
    ensure(!input.isPublished || input.questions.length > 0, 400, 'EMPTY_EXAM', 'A published exam requires questions.');
    ensure(!input.isPublished || input.questions.every(isQuestionComplete), 400, 'INCOMPLETE_QUESTIONS', 'Every question needs a stem, all option texts and an answer key before the exam is published.');
    ensure(input.questionType === 'mixed' || input.questions.every(question => question.type === input.questionType), 400, 'QUESTION_TYPE_MISMATCH', 'Questions must match the exam question type.');
    let bounds;
    if (input.questionType === 'mixed') {
      const course = await one(transaction, 'SELECT mixed_negative_marking_min,mixed_negative_marking_max,mixed_pass_mark_min,mixed_pass_mark_max FROM courses WHERE id=$1', [input.courseId]);
      // A missing course fails the same way the exams.course_id foreign key would have:
      // the generic 23503 -> 409 CONFLICT handler in web-app.js. Matched here explicitly
      // so this now-earlier lookup doesn't change the response before that insert runs.
      ensure(course, 409, 'CONFLICT', 'This change conflicts with an existing record or constraint.');
      bounds = { negativeMarkingMin: Number(course.mixed_negative_marking_min), negativeMarkingMax: Number(course.mixed_negative_marking_max),
        passMarkMin: Number(course.mixed_pass_mark_min), passMarkMax: Number(course.mixed_pass_mark_max) };
    }
    if (bounds && !input.isPublished) validateMixedBounds(input, bounds);
    validatePublication(input, bounds);
  }

  /**
   * Moving an exam's schedule after students have started (e.g. most of the batch missed it).
   * The closing time may only move later, so nobody already admitted loses time and in-progress
   * deadlines (fixed when each attempt began) stay valid. A live exam runs on one shared clock, so
   * its closing time stays put. Once results are out, nothing moves: students who sat it may have
   * seen the answers, and reopening would hand them to everyone else.
   */
  async function validateReschedule(transaction, existing, input) {
    const time = value => (value ? new Date(value).getTime() : null);
    const closesChanged = time(input.closesAt) !== time(existing.closes_at);
    const resultsChanged = time(input.resultsAt) !== time(existing.results_at);
    if (!closesChanged && !resultsChanged) return;
    ensure(!resultsReleased(existing), 409, 'RESULTS_ALREADY_RELEASED',
      'Results for this exam are already out, so its closing and release times can no longer change: students who sat it may have seen the answers.');
    if (closesChanged) {
      ensure(existing.type !== 'live', 409, 'LIVE_SCHEDULE_LOCKED', 'A live exam runs on one shared clock, so its closing time cannot change once students have started.');
      const removingClose = input.closesAt === null;
      ensure(removingClose || (existing.closes_at && time(input.closesAt) > time(existing.closes_at)), 400, 'CLOSING_TIME_EARLIER',
        'Once students have started, the closing time can only move later.');
      ensure(removingClose || time(input.closesAt) > Date.now(), 400, 'CLOSING_TIME_PAST', 'Choose a closing time in the future.');
    }
  }
  route('POST', '/admin/exams', { auth: 'admin', body: examFields }, request => saveExam(request, true));
  route('PATCH', '/admin/exams/:id', { auth: 'admin', body: partialFields(examFields) }, request => saveExam(request, false));
  route('DELETE', '/admin/exams/:id', { auth: 'admin' }, async request => database.transaction(async transaction => {
    const exam = await one(transaction, 'SELECT id FROM exams WHERE id=$1 FOR UPDATE', [request.params.id]);
    ensure(exam, 404, 'NOT_FOUND', 'Exam not found.');
    ensure(!await one(transaction, 'SELECT id FROM exam_attempts WHERE exam_id=$1 LIMIT 1', [exam.id]), 409, 'EXAM_LOCKED', 'Exams with attempts cannot be deleted.');
    await transaction.query('DELETE FROM exams WHERE id=$1', [exam.id]);
    await audit(transaction, request.auth.user_id, 'exam.deleted', exam.id);
    return { ok: true };
  }));
}

export async function finalizeExpiredAttempts(database) {
  return database.transaction(async transaction => {
    const attempts = (await transaction.query('SELECT * FROM exam_attempts WHERE submitted_at IS NULL AND ends_at<=now() ORDER BY ends_at LIMIT 100 FOR UPDATE SKIP LOCKED')).rows;
    for (const attempt of attempts) await finalize(transaction, attempt, true);
    return attempts.length;
  });
}
