import { z } from 'zod';
import { one } from '../db.js';
import { ensure, uuid, text, pageQuery, audit, ApiError, partialFields } from '../http.js';
import { signContentToken, verifyContentToken } from '../security.js';
import { releasedSql } from './result-release.js';
import { BlockedAddressError, isAllowedMediaUrl, safeFetch } from '../safe-fetch.js';
import { localPdfPath, readLocalPdf } from '../uploads.js';

export const money = z.number().min(0).max(1000000).refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001, 'Use at most two decimal places');
const timestamp = z.string().datetime({ offset: true });
export const webUrl = z.string().url().max(2048).refine(value => value.startsWith('https://'), 'An HTTPS URL is required');
// Posters may be self-hosted under the frontend's /assets folder as well as on an HTTPS CDN.
// Lecture files are fetched by the server on a student's behalf, so they must be public HTTPS addresses.
const mediaUrl = webUrl.refine(isAllowedMediaUrl, 'Use a public HTTPS address (no localhost or private network addresses).');
const imagePath = z.union([webUrl, z.string().regex(/^\/[A-Za-z0-9_\-./%]{1,500}$/), z.literal('')]);
// 'ALL' is reserved: the public catalogue uses it to mean "every category".
const courseCategory = z.string().trim().min(1).max(60).refine(value => value.toUpperCase() !== 'ALL', 'This category name is reserved');
const clock = z.union([z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), z.literal('')]);
const metadata = z.object({
  subtitle: z.string().max(500).default(''), description: z.string().max(20000).default(''),
  thumbnailUrl: imagePath.default(''), highlights: z.array(text).max(20).default([]),
  duration: z.string().max(100).default(''), batchGroup: z.string().max(80).default(''), batchType: z.string().max(80).default(''),
  session: z.string().max(80).default(''), branch: z.enum(['online', 'offline']).default('online'),
  startsOn: timestamp.nullable().default(null), isFeatured: z.boolean().default(false),
  classTime: z.object({ start: clock.default(''), end: clock.default('') }).strict().default({ start: '', end: '' }),
  classDays: z.array(z.enum(['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'])).max(7).default([]),
  offer: z.object({
    type: z.enum(['date', 'seats']).default('date'),
    label: z.string().trim().min(1).max(120),
    endsAt: timestamp.nullable().default(null),
    seatLimit: z.number().int().positive().nullable().default(null),
  }).strict().nullable().default(null),
}).strict();
const courseFields = z.object({
  slug: z.string().min(3).max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), title: text,
  category: courseCategory, price: money, discountPrice: money.nullable().optional(),
  accessDays: z.number().int().min(1).max(3650).default(180), isPublished: z.boolean().default(false),
  // Allowed negativeMarking/passMark range for this course's "mixed" exams. Permissive
  // defaults mean this is opt-in: existing exams are unaffected until an admin narrows it.
  mixedNegativeMarkingMin: z.number().min(0).max(1000).multipleOf(0.001).default(0),
  mixedNegativeMarkingMax: z.number().min(0).max(1000).multipleOf(0.001).default(1000),
  mixedPassMarkMin: z.number().min(0).max(100).multipleOf(0.001).default(0),
  mixedPassMarkMax: z.number().min(0).max(100).multipleOf(0.001).default(100),
  ...metadata.shape,
}).strict();
const instructorReviewFields = z.object({
  rating: z.number().int().min(1).max(5),
  feedback: z.string().trim().min(1).max(2000),
}).strict();
const videoFields = z.object({
  courseId: uuid, title: text, src: z.union([mediaUrl, z.literal('')]).default(''), notesUrl: z.union([mediaUrl.refine(value => !isDriveFolderUrl(value), 'Link to the PDF file itself, not a Google Drive folder.'), z.string().regex(localPdfPath), z.literal('')]).default(''),
  durationMinutes: z.number().int().min(0).max(1440).default(0), scheduledAt: timestamp,
  status: z.enum(['draft', 'published']).default('draft'), position: z.number().int().min(0).max(100000).default(0),
  chapterId: uuid.nullable().default(null),
}).strict();
const chapterFields = z.object({
  courseId: uuid, title: text, position: z.number().int().min(0).max(100000).default(0),
}).strict();
const scheduleFields = z.object({
  courseId: uuid, scheduledAt: timestamp, exam: text.default('NO EXAM'), solveClass: text.default('NO CLASS'), lecture: text.default('NO CLASS'),
  examId: uuid.nullable().default(null), solveClassVideoId: uuid.nullable().default(null), lectureVideoId: uuid.nullable().default(null),
}).strict();
// Facet filters arrive as one comma-separated query value (`?batchTypes=a,b`).
const facetList = z.preprocess(value => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : value, z.array(z.string().max(80)).max(20)).optional();
const catalogQuery = pageQuery.extend({
  category: z.string().trim().min(1).max(60).optional(), group: z.string().max(80).optional(),
  search: z.string().max(200).optional(), featured: z.enum(['true', 'false']).optional(),
  batchTypes: facetList, sessions: facetList, branches: facetList,
});

export function courseDto(row) {
  return { ...metadata.parse(row.metadata ?? {}), id: row.id, slug: row.slug, title: row.title, category: row.category,
    price: row.price_minor / 100, discountPrice: row.discount_minor === null ? null : row.discount_minor / 100,
    accessDays: row.access_days, isPublished: row.is_published, status: row.is_published ? 'published' : 'draft',
    mixedNegativeMarkingMin: Number(row.mixed_negative_marking_min), mixedNegativeMarkingMax: Number(row.mixed_negative_marking_max),
    mixedPassMarkMin: Number(row.mixed_pass_mark_min), mixedPassMarkMax: Number(row.mixed_pass_mark_max),
    lessonCount: Number(row.lesson_count || 0), enrolledCount: Number(row.enrolled_count || 0), enrolled: Number(row.enrolled_count || 0), createdAt: row.created_at };
}

const dhaka = { timeZone: 'Asia/Dhaka' };
const isoDate = new Intl.DateTimeFormat('en-CA', { ...dhaka, year: 'numeric', month: '2-digit', day: '2-digit' });
const clock12 = new Intl.DateTimeFormat('en-US', { ...dhaka, hour: '2-digit', minute: '2-digit', hour12: true });
const clock24 = new Intl.DateTimeFormat('en-GB', { ...dhaka, hour: '2-digit', minute: '2-digit', hour12: false });
// en-US for the month: en-GB abbreviates September as "Sept".
const dayPart = new Intl.DateTimeFormat('en-GB', { ...dhaka, day: '2-digit' });
const monthPart = new Intl.DateTimeFormat('en-US', { ...dhaka, month: 'short' });
const yearPart = new Intl.DateTimeFormat('en-GB', { ...dhaka, year: 'numeric' });
const weekday = new Intl.DateTimeFormat('en-GB', { ...dhaka, weekday: 'long' });
const longDate = { format: date => `${dayPart.format(date)} ${monthPart.format(date)} ${yearPart.format(date)}` };

export function formatMinutes(minutes) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest}m`;
  return `${hours}h ${String(rest).padStart(2, '0')}m`;
}

export async function requireCourseAccess(database, auth, courseId) {
  if (auth.role === 'admin') return;
  const enrollment = await one(database, `SELECT id FROM enrollments WHERE user_id=$1 AND course_id=$2 AND status='active' AND starts_at<=now() AND expires_at>now()`, [auth.user_id, courseId]);
  ensure(enrollment, 403, 'ENROLLMENT_REQUIRED', 'An active enrollment is required.');
}

export function videoDto(row) {
  const date = new Date(row.scheduled_at);
  return { id: row.id, courseId: row.course_id, courseName: row.course_name, title: row.title, src: row.src, videoUrl: row.src, notesUrl: row.notes_url ?? '',
    chapterId: row.chapter_id ?? null, chapterTitle: row.chapter_title ?? null,
    scheduledAt: row.scheduled_at, scheduledDate: isoDate.format(date), scheduledTime: clock12.format(date), duration: formatMinutes(row.duration_minutes),
    durationMinutes: row.duration_minutes, status: row.status, position: row.position };
}

const YOUTUBE_HOSTS = new Set(['youtube.com', 'youtu.be', 'youtube-nocookie.com']);
export function isYouTubeUrl(url) {
  if (!url) return false;
  try { return YOUTUBE_HOSTS.has(new URL(url).hostname.replace(/^(www|m)\./, '')); }
  catch { return false; }
}

const isDriveFolderUrl = value => /^https:\/\/drive\.google\.com\/drive\/(u\/\d+\/)?folders\//.test(value);

// A Google Drive "share" link opens Google's HTML viewer, not the file. Fetch the file itself instead.
export function directNotesUrl(value) {
  const id = driveFileId(value);
  return id ? `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download` : value;
}

/** Google's own viewer page for a Drive file link, or null when the link is not a Drive file. */
export function driveViewUrl(value) {
  const id = driveFileId(value);
  return id ? `https://drive.google.com/file/d/${encodeURIComponent(id)}/view` : null;
}

function driveFileId(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.hostname !== 'drive.google.com') return null;
  return url.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1] ?? (/^\/(open|uc)$/.test(url.pathname) ? url.searchParams.get('id') : null);
}

function isCloudinaryUrl(value) {
  try { return new URL(value).hostname === 'res.cloudinary.com'; } catch { return false; }
}

/** "Lesson 3: Airway" -> "Lesson 3 Airway.pdf", safe inside a quoted Content-Disposition filename. */
function notesFileName(title) {
  return `${String(title ?? '').replace(/[^\w\s.-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'lecture-notes'}.pdf`;
}

// The student-facing shape of a lesson. A YouTube link is inherently public (the
// iframe embed needs the real URL and the video ID is the actual access boundary
// already), but a directly-hosted file's permanent URL must never reach the
// client — it would keep working forever, bypassing enrollment expiry and
// letting anyone who copies it stream or download the paid file. Those are
// fetched just-in-time through a short-lived signed link (see /content/:token).
export function publicVideoDto(row) {
  const dto = videoDto(row);
  const youTube = isYouTubeUrl(row.src);
  return { ...dto, src: youTube ? dto.src : '', videoUrl: youTube ? dto.videoUrl : '', notesUrl: '',
    hasVideo: Boolean(row.src), hasNotes: Boolean(row.notes_url), videoIsFile: Boolean(row.src) && !youTube };
}

export function chapterDto(row) {
  return { id: row.id, courseId: row.course_id, title: row.title, position: row.position, videoCount: Number(row.video_count || 0) };
}

export function scheduleDto(row) {
  const date = new Date(row.scheduled_at);
  return { id: row.id, courseId: row.course_id, courseName: row.course_name, scheduledAt: row.scheduled_at,
    date: isoDate.format(date), time: clock24.format(date), dateTime: `${longDate.format(date)}, ${weekday.format(date)}\n${clock12.format(date)}`,
    exam: row.exam, solveClass: row.solve_class, lecture: row.lecture,
    examId: row.exam_id ?? null, solveClassVideoId: row.solve_lesson_id ?? null, lectureVideoId: row.lecture_lesson_id ?? null };
}

const courseSelect = `SELECT c.*,
  (SELECT count(*) FROM lessons l WHERE l.course_id=c.id AND l.status='published') AS lesson_count,
  (SELECT count(*) FROM enrollments e WHERE e.course_id=c.id AND e.status='active' AND e.expires_at>now()) AS enrolled_count FROM courses c`;

export function courseRoutes(route, database, config) {
  // Every category and batch group that has a published course, with how many. The public Batches page builds its
  // cards from this, so a category or group an admin creates appears there as soon as one of its courses is published.
  route('GET', '/catalog', {}, async () => {
    const rows = (await database.query(`SELECT category, NULLIF(metadata->>'batchGroup','') AS batch_group, count(*)::int AS count
      FROM courses WHERE is_published GROUP BY 1,2 ORDER BY 1,2`)).rows;
    return rows.map(row => ({ category: row.category, batchGroup: row.batch_group, count: row.count }));
  });
  route('GET', '/courses', { query: catalogQuery }, async request => {
    const query = request.query;
    const values = [];
    const conditions = ['c.is_published'];
    function filter(sql, value) { values.push(value); conditions.push(sql.replace('?', `$${values.length}`)); }
    if (query.category && query.category !== 'ALL') filter('c.category=?', query.category);
    if (query.group) filter("c.metadata->>'batchGroup'=?", query.group);
    if (query.featured === 'true') conditions.push("c.metadata->>'isFeatured'='true'");
    if (query.search) filter("(c.title || ' ' || COALESCE(c.metadata->>'subtitle','')) ILIKE ?", `%${query.search.replace(/[\\%_]/g, character => `\\${character}`)}%`);
    for (const [field, key] of [['batchTypes', 'batchType'], ['sessions', 'session'], ['branches', 'branch']]) {
      if (query[field]?.length) filter(`c.metadata->>'${key}'=ANY(?::text[])`, query[field]);
    }
    values.push(query.limit, query.offset);
    const rows = (await database.query(`${courseSelect} WHERE ${conditions.join(' AND ')} ORDER BY c.created_at DESC,c.id LIMIT $${values.length - 1} OFFSET $${values.length}`, values)).rows;
    return rows.map(courseDto);
  });
  route('GET', '/courses/:slug', {}, async request => {
    const course = await one(database, `${courseSelect} WHERE c.slug=$1 AND c.is_published`, [request.params.slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    const lessons = (await database.query("SELECT id,title,duration_minutes FROM lessons WHERE course_id=$1 AND status='published' ORDER BY position,id", [course.id])).rows;
    return { ...courseDto(course), curriculum: [{ id: course.id, title: 'Lectures', lessons: lessons.map(lesson => ({ id: lesson.id, title: lesson.title, durationMinutes: lesson.duration_minutes })) }] };
  });
  async function reviewCourse(slug) {
    const course = await one(database, 'SELECT id FROM courses WHERE slug=$1 AND is_published', [slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    return course;
  }
  /**
   * Who may review the instructor: a student with an active enrollment who has completed the course. Completed means every
   * released lesson is done (the same rule as the "Completed" badge on My Courses), and the course has at least one.
   */
  async function reviewEligibility(auth, courseId) {
    if (auth.role !== 'student') return { enrolled: false, completed: false };
    const row = await one(database, `SELECT
      EXISTS(SELECT 1 FROM enrollments WHERE user_id=$1 AND course_id=$2 AND status='active' AND starts_at<=now() AND expires_at>now()) AS enrolled,
      (SELECT count(*)::int FROM lessons l WHERE l.course_id=$2 AND l.status='published' AND l.scheduled_at<=now()) AS total,
      (SELECT count(*)::int FROM lessons l WHERE l.course_id=$2 AND l.status='published' AND l.scheduled_at<=now()
        AND EXISTS(SELECT 1 FROM lesson_progress p WHERE p.user_id=$1 AND p.lesson_id=l.id)) AS done`, [auth.user_id, courseId]);
    return { enrolled: row.enrolled, completed: row.total > 0 && row.done === row.total };
  }
  route('GET', '/courses/:slug/reviews', { query: pageQuery }, async request => {
    const course = await reviewCourse(request.params.slug);
    const summary = await one(database, 'SELECT count(*) AS total, COALESCE(avg(rating),0) AS average FROM instructor_reviews WHERE course_id=$1', [course.id]);
    const reviews = (await database.query(`SELECT review.id, review.rating, review.feedback, review.updated_at AS "updatedAt", student.full_name AS "studentName"
      FROM instructor_reviews review JOIN users student ON student.id=review.user_id
      WHERE review.course_id=$1 ORDER BY review.updated_at DESC,review.id LIMIT $2 OFFSET $3`, [course.id, request.query.limit, request.query.offset])).rows;
    return { total: Number(summary.total), average: Number(summary.average), reviews };
  });
  route('GET', '/courses/:slug/review', { auth: 'active' }, async request => {
    const course = await reviewCourse(request.params.slug);
    const review = await one(database, 'SELECT id,rating,feedback FROM instructor_reviews WHERE course_id=$1 AND user_id=$2', [course.id, request.auth.user_id]);
    const { enrolled, completed } = await reviewEligibility(request.auth, course.id);
    return { canReview: enrolled && completed, enrolled, completed, review: review ?? null };
  });
  route('POST', '/courses/:slug/review', { auth: 'active', body: instructorReviewFields }, async request => {
    const course = await reviewCourse(request.params.slug);
    const { enrolled, completed } = await reviewEligibility(request.auth, course.id);
    ensure(enrolled, 403, 'ENROLLMENT_REQUIRED', 'An active student enrollment is required to review this instructor.');
    ensure(completed, 403, 'COURSE_NOT_COMPLETED', 'Complete every lesson of the course before reviewing the instructor.');
    return one(database, `INSERT INTO instructor_reviews(course_id,user_id,rating,feedback) VALUES ($1,$2,$3,$4)
      ON CONFLICT(course_id,user_id) DO UPDATE SET rating=EXCLUDED.rating,feedback=EXCLUDED.feedback,updated_at=now()
      RETURNING id,rating,feedback`, [course.id, request.auth.user_id, request.body.rating, request.body.feedback]);
  });
  route('DELETE', '/courses/:slug/review', { auth: 'active' }, async request => {
    const course = await reviewCourse(request.params.slug);
    await database.query('DELETE FROM instructor_reviews WHERE course_id=$1 AND user_id=$2', [course.id, request.auth.user_id]);
    return { ok: true };
  });
  // Admin moderation: every review (published or not) with who wrote it, and removal of one that breaks the rules.
  route('GET', '/admin/reviews', { auth: 'admin', query: pageQuery.extend({ courseId: uuid.optional(), rating: z.coerce.number().int().min(1).max(5).optional() }) }, async request => {
    const params = [request.query.courseId || null, request.query.rating || null];
    const where = 'WHERE ($1::uuid IS NULL OR review.course_id=$1) AND ($2::int IS NULL OR review.rating=$2)';
    const summary = await one(database, `SELECT count(*) AS total, COALESCE(avg(rating),0) AS average FROM instructor_reviews review ${where}`, params);
    const reviews = (await database.query(`SELECT review.id, review.rating, review.feedback, review.created_at AS "createdAt", review.updated_at AS "updatedAt",
        review.user_id AS "userId", student.full_name AS "studentName", student.mobile AS "studentMobile",
        review.course_id AS "courseId", course.title AS "courseTitle", course.slug AS "courseSlug", course.category AS "courseCategory"
      FROM instructor_reviews review JOIN users student ON student.id=review.user_id JOIN courses course ON course.id=review.course_id
      ${where} ORDER BY review.updated_at DESC,review.id LIMIT $3 OFFSET $4`, [...params, request.query.limit, request.query.offset])).rows;
    return { total: Number(summary.total), average: Number(summary.average), reviews };
  });
  route('DELETE', '/admin/reviews/:id', { auth: 'admin' }, async request => database.transaction(async transaction => {
    const removed = await one(transaction, 'DELETE FROM instructor_reviews WHERE id=$1 RETURNING id,course_id,user_id,rating', [request.params.id]);
    ensure(removed, 404, 'NOT_FOUND', 'Review not found.');
    await audit(transaction, request.auth.user_id, 'review.removed', removed.id, { courseId: removed.course_id, userId: removed.user_id, rating: removed.rating });
    return { ok: true };
  }));
  route('POST', '/courses/:id/enroll', { auth: 'active' }, async request => {
    const course = await one(database, 'SELECT * FROM courses WHERE id=$1 AND is_published', [request.params.id]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    const enrollment = await one(database, `INSERT INTO enrollments(user_id,course_id) VALUES ($1,$2)
      ON CONFLICT(user_id,course_id) DO UPDATE SET course_id=EXCLUDED.course_id RETURNING *`, [request.auth.user_id, course.id]);
    return { ok: true, courseId: course.id, enrollmentId: enrollment.id, redirectTo: `/dashboard/checkout/${course.slug}` };
  });
  route('GET', '/courses/:slug/videos', { auth: 'active' }, async request => {
    const course = await one(database, 'SELECT id FROM courses WHERE slug=$1', [request.params.slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    await requireCourseAccess(database, request.auth, course.id);
    const rows = (await database.query(`SELECT l.*, ch.title AS chapter_title FROM lessons l LEFT JOIN chapters ch ON ch.id=l.chapter_id
      WHERE l.course_id=$1 AND l.status='published' AND l.scheduled_at<=now()
      ORDER BY COALESCE(ch.position,999999), l.chapter_id IS NULL, l.position, l.scheduled_at, l.id`, [course.id])).rows;
    const groups = new Map();
    for (const row of rows) {
      const video = publicVideoDto(row);
      const key = video.chapterId ?? 'uncategorized';
      if (!groups.has(key)) groups.set(key, { chapterId: video.chapterId, chapterTitle: video.chapterTitle ?? 'Uncategorized', videos: [] });
      groups.get(key).videos.push(video);
    }
    return [...groups.values()];
  });

  async function lessonContent(auth, id, kind) {
    const lesson = await one(database, 'SELECT * FROM lessons WHERE id=$1', [id]);
    ensure(lesson, 404, 'NOT_FOUND', 'Lesson not found.');
    if (auth.role !== 'admin') ensure(lesson.status === 'published' && new Date(lesson.scheduled_at) <= new Date(), 404, 'NOT_FOUND', 'Lesson not found.');
    await requireCourseAccess(database, auth, lesson.course_id);
    const url = kind === 'notes' ? lesson.notes_url : lesson.src;
    ensure(url, 404, 'NOT_FOUND', kind === 'notes' ? 'No lecture notes for this lesson.' : 'No video for this lesson.');
    return { lesson, url };
  }

  // Issues a short-lived signed link rather than the permanent source URL. Enrollment
  // is re-checked on every call, so unenrolling or expiring access stops new links
  // from being minted even though a link already handed out keeps working until it expires.
  route('GET', '/lessons/:id/content-url', { auth: 'active', query: z.object({ kind: z.enum(['video', 'notes']) }) }, async request => {
    const { lesson, url } = await lessonContent(request.auth, request.params.id, request.query.kind);
    ensure(!isYouTubeUrl(url), 400, 'DIRECT_LINK_ONLY', 'This lesson plays directly; no signed link is issued for it.');
    // Notes the academy keeps on Google Drive open in Drive itself. Enrolment was checked
    // above, but the Drive link is permanent: whoever it is shared with can keep it.
    const drive = request.query.kind === 'notes' ? driveViewUrl(url) : null;
    if (drive) return { url: drive, expiresIn: null };
    // Uploaded PDFs on Cloudinary open there directly: a serverless function cannot send a response over
    // 4.5 MB, so it must not relay them. The address is unguessable but, like a Drive link, it does not expire.
    if (request.query.kind === 'notes' && isCloudinaryUrl(url)) return { url, expiresIn: null };
    // Notes are a single download, so a few minutes is plenty. A video's playback session can
    // run far longer than that, so its link outlives the lecture (with headroom for pausing).
    const ttlSeconds = request.query.kind === 'notes' ? 300 : Math.min(6 * 3600, Math.max(1800, (lesson.duration_minutes || 60) * 120));
    const token = signContentToken({ lessonId: lesson.id, kind: request.query.kind, userId: request.auth.user_id }, config.tokenSecret, ttlSeconds);
    return { url: `/api/content/${token}`, expiresIn: ttlSeconds };
  });

  // No `auth` here by design: this URL is embedded directly in a <video src> / <a href>,
  // which cannot carry an Authorization header. The signed, expiring token is the credential, but it names
  // the student it was minted for and is re-checked against their account and enrolment on every use, so
  // an expired enrolment, a suspension or an unpublished lesson stops working at once, not when the link lapses.
  route('GET', '/content/:token', { rateLimit: { max: 600, timeWindow: '1 minute' } }, async (request, reply) => {
    const payload = verifyContentToken(request.params.token, config.tokenSecret);
    ensure(payload?.userId, 403, 'LINK_EXPIRED', 'This link has expired. Reload the page and try again.');
    const lesson = await one(database, 'SELECT title,src,notes_url,course_id,status,scheduled_at FROM lessons WHERE id=$1', [payload.lessonId]);
    const holder = await one(database, 'SELECT role,status FROM users WHERE id=$1', [payload.userId]);
    ensure(lesson && holder?.status === 'active', 403, 'LINK_EXPIRED', 'This link has expired. Reload the page and try again.');
    if (holder.role !== 'admin') {
      ensure(lesson.status === 'published' && new Date(lesson.scheduled_at) <= new Date(), 403, 'LINK_EXPIRED', 'This link has expired. Reload the page and try again.');
      await requireCourseAccess(database, { role: holder.role, user_id: payload.userId }, lesson.course_id);
    }
    const notes = payload.kind === 'notes';
    const url = notes ? lesson?.notes_url && directNotesUrl(lesson.notes_url) : lesson?.src;
    ensure(url, 404, 'NOT_FOUND', 'This content is no longer available.');
    const headers = { 'cache-control': 'private, no-store' };
    if (notes) headers['content-disposition'] = `inline; filename="${notesFileName(lesson.title)}"`;
    // An uploaded PDF kept on this server's disk (no Cloudinary configured).
    if (notes && localPdfPath.test(url)) {
      const bytes = await readLocalPdf(config, url);
      ensure(bytes, 404, 'NOT_FOUND', 'This content is no longer available.');
      return new Response(bytes, { headers: { ...headers, 'content-type': 'application/pdf', 'content-length': String(bytes.length) } });
    }
    let upstream;
    try {
      upstream = await safeFetch(url, request.headers.range ? { headers: { range: request.headers.range } } : {});
    } catch (error) {
      if (error instanceof BlockedAddressError) request.log.warn({ lessonId: payload.lessonId }, 'Blocked a lecture URL that points at a non-public address');
      throw new ApiError(502, 'UPSTREAM_UNAVAILABLE', 'The content host could not be reached.');
    }
    // A web page instead of a file means the link is wrong or not shared publicly (Drive answers a private file with a sign-in page).
    if (notes && /^text\/html/i.test(upstream.headers['content-type'] ?? '')) {
      upstream.body?.cancel?.().catch?.(() => {});
      throw new ApiError(502, 'NOTES_NOT_A_FILE', "The lecture notes link doesn't lead to a PDF file. Ask the academy to check it is shared with \"Anyone with the link\".");
    }
    reply.code(upstream.status);
    for (const name of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
      const value = upstream.headers[name];
      if (value) headers[name] = value;
    }
    // Hosts like Drive label the PDF as a generic binary, which browsers will not display.
    if (notes && (!headers['content-type'] || /octet-stream|binary/i.test(headers['content-type']))) headers['content-type'] = 'application/pdf';
    return new Response(upstream.body, { headers });
  });

  route('POST', '/lessons/:id/complete', { auth: 'active' }, async request => {
    const lesson = await one(database, "SELECT * FROM lessons WHERE id=$1 AND status='published' AND scheduled_at<=now()", [request.params.id]);
    ensure(lesson, 404, 'NOT_FOUND', 'Lesson not found.');
    await requireCourseAccess(database, request.auth, lesson.course_id);
    await database.query('INSERT INTO lesson_progress(user_id,lesson_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [request.auth.user_id, lesson.id]);
    return { ok: true };
  });
  async function requireLesson(auth, id) {
    const lesson = await one(database, "SELECT * FROM lessons WHERE id=$1 AND status='published' AND scheduled_at<=now()", [id]);
    ensure(lesson, 404, 'NOT_FOUND', 'Lesson not found.');
    await requireCourseAccess(database, auth, lesson.course_id);
    return lesson;
  }
  // Personal notes: the database is the source of truth. `user_id` always comes from the
  // authenticated session, never the request body, so one student can never read or
  // overwrite another's notes.
  route('GET', '/lessons/:id/notes', { auth: 'active' }, async request => {
    const lesson = await requireLesson(request.auth, request.params.id);
    const note = await one(database, 'SELECT content,updated_at FROM lesson_notes WHERE user_id=$1 AND lesson_id=$2', [request.auth.user_id, lesson.id]);
    return { content: note?.content ?? '', updatedAt: note?.updated_at ?? null };
  });
  route('PUT', '/lessons/:id/notes', { auth: 'active', body: z.object({ content: z.string().max(20000) }).strict() }, async request => {
    const lesson = await requireLesson(request.auth, request.params.id);
    const note = await one(database, `INSERT INTO lesson_notes(user_id,lesson_id,content) VALUES ($1,$2,$3)
      ON CONFLICT(user_id,lesson_id) DO UPDATE SET content=$3,updated_at=now() RETURNING content,updated_at`, [request.auth.user_id, lesson.id, request.body.content]);
    return { content: note.content, updatedAt: note.updated_at };
  });
  route('GET', '/courses/:slug/schedule', {}, async request => {
    const course = await one(database, 'SELECT id FROM courses WHERE slug=$1 AND is_published', [request.params.slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'This course could not be found.');
    return (await database.query('SELECT * FROM schedules WHERE course_id=$1 ORDER BY scheduled_at,id', [course.id])).rows.map(scheduleDto);
  });
  // Students only see exams whose results have been released; admins see every published exam.
  async function courseLeaderboard(database, courseId, userId, limit = 50, offset = 0, { includeUnreleased = false } = {}) {
    const standings = await one(database, `WITH course_exams AS (
      SELECT id FROM exams WHERE course_id=$1 AND is_published=true${includeUnreleased ? '' : ` AND ${releasedSql('exams')}`}
    ), user_scores AS (
      SELECT a.user_id, u.full_name, sum((a.result->>'score')::numeric) as total_score
      FROM exam_attempts a
      JOIN users u ON u.id = a.user_id
      WHERE a.exam_id IN (SELECT id FROM course_exams) AND a.submitted_at IS NOT NULL AND u.role='student'
      GROUP BY a.user_id, u.full_name
    ), ranked AS (
      SELECT user_id, full_name, total_score,
        rank() OVER (ORDER BY total_score DESC)::int AS rank,
        count(*) OVER (PARTITION BY total_score)::int AS tied_count
      FROM user_scores
    ), entries AS (
      SELECT user_id,rank,jsonb_build_object(
        'userId', user_id, 'rank',rank,'name',full_name,'score',total_score,
        'tied',tied_count>1,'isMe',user_id=$2::uuid
      ) AS entry FROM ranked
    ), page AS (
      SELECT * FROM entries ORDER BY rank,user_id LIMIT $3 OFFSET $4
    )
    SELECT (SELECT count(*)::int FROM ranked) AS participants,
      (SELECT max(total_score) FROM ranked) AS highest_score,
      (SELECT round(avg(total_score),3) FROM ranked) AS average_score,
      (SELECT entry FROM entries WHERE user_id=$2::uuid) AS me,
      COALESCE((SELECT jsonb_agg(entry ORDER BY rank,user_id) FROM page),'[]'::jsonb) AS items`,
    [courseId, userId, limit, offset]);

    return { participants: standings.participants, highestScore: standings.highest_score === null ? null : Number(standings.highest_score), averageScore: standings.average_score === null ? null : Number(standings.average_score), me: standings.me, items: standings.items, limit, offset };
  }

  route('GET', '/courses/:slug/leaderboard', { auth: 'active', query: pageQuery }, async request => {
    const course = await one(database, 'SELECT id FROM courses WHERE slug=$1', [request.params.slug]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'Course not found.');
    await requireCourseAccess(database, request.auth, course.id);
    return courseLeaderboard(database, course.id, request.auth.user_id, request.query.limit, request.query.offset);
  });

  route('GET', '/admin/courses/:id/leaderboard', { auth: 'admin', query: pageQuery }, async request => {
    const course = await one(database, 'SELECT id FROM courses WHERE id=$1', [request.params.id]);
    ensure(course, 404, 'COURSE_NOT_FOUND', 'Course not found.');
    return courseLeaderboard(database, course.id, request.auth.user_id, request.query.limit, request.query.offset, { includeUnreleased: true });
  });

  route('GET', '/admin/courses', { auth: 'admin', query: pageQuery }, async request => (await database.query(`${courseSelect} ORDER BY c.created_at DESC,c.id LIMIT $1 OFFSET $2`, [request.query.limit, request.query.offset])).rows.map(courseDto));
  route('GET', '/admin/courses/:id', { auth: 'admin' }, async request => {
    const course = await one(database, `${courseSelect} WHERE c.id=$1`, [request.params.id]);
    ensure(course, 404, 'NOT_FOUND', 'Course not found.');
    return courseDto(course);
  });

  async function saveCourse(request, creating) {
    return database.transaction(async transaction => {
      const existing = creating ? null : await one(transaction, 'SELECT * FROM courses WHERE id=$1 FOR UPDATE', [request.params.id]);
      if (!creating) ensure(existing, 404, 'NOT_FOUND', 'Course not found.');
      const previous = existing ? Object.fromEntries(Object.entries(courseDto(existing)).filter(([key]) => key in courseFields.shape)) : {};
      const input = courseFields.parse({ ...previous, ...request.body });
      ensure(input.discountPrice == null || input.discountPrice <= input.price, 400, 'INVALID_PRICE', 'Discount price cannot exceed the course price.');
      ensure(input.mixedNegativeMarkingMin <= input.mixedNegativeMarkingMax, 400, 'INVALID_NEGATIVE_MARKING_RANGE', 'The minimum deduction cannot exceed the maximum.');
      ensure(input.mixedPassMarkMin <= input.mixedPassMarkMax, 400, 'INVALID_PASS_MARK_RANGE', 'The minimum pass mark cannot exceed the maximum.');
      const presentation = metadata.parse(Object.fromEntries(Object.keys(metadata.shape).map(key => [key, input[key]])));
      const values = [input.slug, input.title, input.category, Math.round(input.price * 100), input.discountPrice == null ? null : Math.round(input.discountPrice * 100), input.accessDays, input.isPublished,
        input.mixedNegativeMarkingMin, input.mixedNegativeMarkingMax, input.mixedPassMarkMin, input.mixedPassMarkMax, JSON.stringify(presentation)];
      const columns = ['slug', 'title', 'category', 'price_minor', 'discount_minor', 'access_days', 'is_published',
        'mixed_negative_marking_min', 'mixed_negative_marking_max', 'mixed_pass_mark_min', 'mixed_pass_mark_max', 'metadata'];
      const saved = creating
        ? await one(transaction, `INSERT INTO courses(${columns.join(',')}) VALUES (${values.map((value, index) => `$${index + 1}`).join(',')}) RETURNING *`, values)
        : await one(transaction, `UPDATE courses SET ${columns.map((column, index) => `${column}=$${index + 1}`).join(',')} WHERE id=$${values.length + 1} RETURNING *`, [...values, existing.id]);
      await audit(transaction, request.auth.user_id, creating ? 'course.created' : 'course.updated', saved.id);
      return courseDto(saved);
    });
  }
  route('POST', '/admin/courses', { auth: 'admin', body: courseFields }, request => saveCourse(request, true));
  route('PATCH', '/admin/courses/:id', { auth: 'admin', body: partialFields(courseFields) }, request => saveCourse(request, false));
  // Deletes a course with everything inside it, but only while no student has touched it: enrolments,
  // payments, attempts, reviews and notes are records the academy must keep, so such a course can only be unpublished.
  route('DELETE', '/admin/courses/:id', { auth: 'admin' }, async request => database.transaction(async transaction => {
    const course = await one(transaction, 'SELECT id,title FROM courses WHERE id=$1 FOR UPDATE', [request.params.id]);
    ensure(course, 404, 'NOT_FOUND', 'Course not found.');
    const studentData = await one(transaction, `SELECT
      EXISTS (SELECT 1 FROM enrollments WHERE course_id=$1)
      OR EXISTS (SELECT 1 FROM payments WHERE course_id=$1)
      OR EXISTS (SELECT 1 FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE p.course_id=$1)
      OR EXISTS (SELECT 1 FROM exam_attempts a JOIN exams e ON e.id=a.exam_id WHERE e.course_id=$1)
      OR EXISTS (SELECT 1 FROM instructor_reviews WHERE course_id=$1)
      OR EXISTS (SELECT 1 FROM lesson_progress p JOIN lessons l ON l.id=p.lesson_id WHERE l.course_id=$1)
      OR EXISTS (SELECT 1 FROM lesson_notes n JOIN lessons l ON l.id=n.lesson_id WHERE l.course_id=$1) AS present`, [course.id]);
    ensure(!studentData.present, 409, 'COURSE_HAS_STUDENT_DATA', 'Students have enrolled in, paid for or used this course, so it cannot be deleted. Unpublish it instead.');
    for (const table of ['schedules', 'lessons', 'chapters', 'exams', 'subscription_plans']) {
      await transaction.query(`DELETE FROM ${table} WHERE course_id=$1`, [course.id]);
    }
    await transaction.query('DELETE FROM courses WHERE id=$1', [course.id]);
    await audit(transaction, request.auth.user_id, 'course.deleted', course.id, { title: course.title });
    return { ok: true };
  }));

  for (const kind of ['videos', 'schedules']) {
    const video = kind === 'videos';
    const table = video ? 'lessons' : 'schedules';
    const schema = video ? videoFields : scheduleFields;
    const dto = video ? videoDto : scheduleDto;
    route('GET', `/admin/${kind}`, { auth: 'admin', query: pageQuery.extend({ courseId: uuid.optional(), status: z.enum(['draft', 'published', 'ALL']).optional() }) }, async request => {
      const rows = (await database.query(`SELECT entry.*,c.title AS course_name${video ? ',ch.title AS chapter_title' : ''} FROM ${table} entry JOIN courses c ON c.id=entry.course_id
        ${video ? 'LEFT JOIN chapters ch ON ch.id=entry.chapter_id' : ''}
        WHERE ($1::uuid IS NULL OR entry.course_id=$1) ${video ? "AND ($4::text IS NULL OR $4='ALL' OR entry.status=$4)" : ''}
        ORDER BY entry.scheduled_at,entry.id LIMIT $2 OFFSET $3`, [request.query.courseId || null, request.query.limit, request.query.offset, ...(video ? [request.query.status || null] : [])])).rows;
      return rows.map(dto);
    });
    async function save(request, creating) {
      return database.transaction(async transaction => {
        const existing = creating ? null : await one(transaction, `SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [request.params.id]);
        if (!creating) ensure(existing, 404, 'NOT_FOUND', 'Record not found.');
        const previous = existing ? video ? { courseId: existing.course_id, title: existing.title, src: existing.src, notesUrl: existing.notes_url, durationMinutes: existing.duration_minutes, scheduledAt: new Date(existing.scheduled_at).toISOString(), status: existing.status, position: existing.position, chapterId: existing.chapter_id }
          : { courseId: existing.course_id, scheduledAt: new Date(existing.scheduled_at).toISOString(), exam: existing.exam, solveClass: existing.solve_class, lecture: existing.lecture, examId: existing.exam_id, solveClassVideoId: existing.solve_lesson_id, lectureVideoId: existing.lecture_lesson_id } : {};
        const input = schema.parse({ ...previous, ...request.body });
        if (existing) ensure(input.courseId === existing.course_id, 409, 'COURSE_IMMUTABLE', 'Create a new record to move content to a different course.');
        if (video) ensure(input.status !== 'published' || input.src, 400, 'VIDEO_SOURCE_REQUIRED', 'Published lessons require a video URL.');
        if (video && input.chapterId) ensure(await one(transaction, 'SELECT id FROM chapters WHERE id=$1 AND course_id=$2', [input.chapterId, input.courseId]), 400, 'INVALID_REFERENCE', 'A lesson\'s chapter must belong to the same course.');
        if (!video) {
          // Routine pointers must stay inside the same course so the public routine never names foreign content.
          for (const [table, id] of [['exams', input.examId], ['lessons', input.solveClassVideoId], ['lessons', input.lectureVideoId]]) {
            if (id) ensure(await one(transaction, `SELECT id FROM ${table} WHERE id=$1 AND course_id=$2`, [id, input.courseId]), 400, 'INVALID_REFERENCE', 'Routine rows may only point at this course\'s own exams and videos.');
          }
        }
        const columns = video ? ['course_id', 'title', 'src', 'notes_url', 'duration_minutes', 'scheduled_at', 'status', 'position', 'chapter_id'] : ['course_id', 'scheduled_at', 'exam', 'solve_class', 'lecture', 'exam_id', 'solve_lesson_id', 'lecture_lesson_id'];
        const values = video ? [input.courseId, input.title, input.src, input.notesUrl, input.durationMinutes, input.scheduledAt, input.status, input.position, input.chapterId] : [input.courseId, input.scheduledAt, input.exam, input.solveClass, input.lecture, input.examId, input.solveClassVideoId, input.lectureVideoId];
        const saved = creating
          ? await one(transaction, `INSERT INTO ${table}(${columns.join(',')}) VALUES (${values.map((value, index) => `$${index + 1}`).join(',')}) RETURNING *`, values)
          : await one(transaction, `UPDATE ${table} SET ${columns.map((column, index) => `${column}=$${index + 1}`).join(',')} WHERE id=$${values.length + 1} RETURNING *`, [...values, existing.id]);
        await audit(transaction, request.auth.user_id, `${kind}.${creating ? 'created' : 'updated'}`, saved.id);
        return dto(saved);
      });
    }
    route('POST', `/admin/${kind}`, { auth: 'admin', body: schema }, request => save(request, true));
    route('PATCH', `/admin/${kind}/:id`, { auth: 'admin', body: partialFields(schema) }, request => save(request, false));
    route('DELETE', `/admin/${kind}/:id`, { auth: 'admin' }, async request => database.transaction(async transaction => {
      // A lesson somebody has already completed is kept (as a draft) so their progress survives.
      const removed = await one(transaction, video
        ? `WITH gone AS (DELETE FROM lessons WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM lesson_progress p WHERE p.lesson_id=lessons.id) RETURNING id),
           kept AS (UPDATE lessons SET status='draft' WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM gone) RETURNING id)
           SELECT id FROM gone UNION ALL SELECT id FROM kept`
        : 'DELETE FROM schedules WHERE id=$1 RETURNING id', [request.params.id]);
      ensure(removed, 404, 'NOT_FOUND', 'Record not found.');
      await audit(transaction, request.auth.user_id, `${kind}.removed`, removed.id);
      return { ok: true };
    }));
  }

  // Chapters group a course's lessons for browsing (e.g. "Airway Management").
  // They carry no video content themselves — a lesson optionally points at one.
  route('GET', '/admin/chapters', { auth: 'admin', query: pageQuery.extend({ courseId: uuid.optional() }) }, async request => {
    const rows = (await database.query(`SELECT ch.*, (SELECT count(*) FROM lessons l WHERE l.chapter_id=ch.id) AS video_count
      FROM chapters ch WHERE ($1::uuid IS NULL OR ch.course_id=$1) ORDER BY ch.position,ch.id LIMIT $2 OFFSET $3`,
      [request.query.courseId || null, request.query.limit, request.query.offset])).rows;
    return rows.map(chapterDto);
  });
  async function saveChapter(request, creating) {
    return database.transaction(async transaction => {
      const existing = creating ? null : await one(transaction, 'SELECT * FROM chapters WHERE id=$1 FOR UPDATE', [request.params.id]);
      if (!creating) ensure(existing, 404, 'NOT_FOUND', 'Chapter not found.');
      // New chapters default to the end of the course's list.
      const nextPosition = creating ? (await one(transaction, 'SELECT count(*)::int AS count FROM chapters WHERE course_id=$1', [request.body.courseId]))?.count ?? 0 : 0;
      const previous = existing ? { courseId: existing.course_id, title: existing.title, position: existing.position } : { position: nextPosition };
      const input = chapterFields.parse({ ...previous, ...request.body });
      if (existing) ensure(input.courseId === existing.course_id, 409, 'COURSE_IMMUTABLE', 'Create a new chapter to move content to a different course.');
      const saved = creating
        ? await one(transaction, 'INSERT INTO chapters(course_id,title,position) VALUES ($1,$2,$3) RETURNING *', [input.courseId, input.title, input.position])
        : await one(transaction, 'UPDATE chapters SET title=$1,position=$2 WHERE id=$3 RETURNING *', [input.title, input.position, existing.id]);
      await audit(transaction, request.auth.user_id, `chapters.${creating ? 'created' : 'updated'}`, saved.id);
      return chapterDto(saved);
    });
  }
  route('POST', '/admin/chapters', { auth: 'admin', body: chapterFields }, request => saveChapter(request, true));
  route('PATCH', '/admin/chapters/:id', { auth: 'admin', body: partialFields(chapterFields) }, request => saveChapter(request, false));
  route('DELETE', '/admin/chapters/:id', { auth: 'admin' }, async request => database.transaction(async transaction => {
    // Lessons in the chapter are kept; they just fall back to "Uncategorized" (chapter_id is ON DELETE SET NULL).
    const removed = await one(transaction, 'DELETE FROM chapters WHERE id=$1 RETURNING id', [request.params.id]);
    ensure(removed, 404, 'NOT_FOUND', 'Chapter not found.');
    await audit(transaction, request.auth.user_id, 'chapters.removed', removed.id);
    return { ok: true };
  }));
}
