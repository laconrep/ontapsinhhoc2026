"use server"

import { randomUUID } from "crypto"
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { revalidatePath } from "next/cache"
import { db, ensureSchema } from "@/lib/db"
import {
  classes,
  classStudents,
  chapters,
  knowledgePoints,
  lessons,
  questions,
  questionOptions,
  sessions,
  sessionEvents,
  liveAnswers,
} from "@/lib/db/schema"
import { requireRole, getCurrentUser } from "@/lib/auth-helpers"
import { assertSessionAccess } from "@/lib/session-access"
import type { DraftSessionDto, QuizLessonOption } from "@/types"
import { gradeLive } from "@/lib/scoring"
import { publish } from "@/lib/realtime"
import {
  initLiveState,
  getLiveState,
  clearLiveState,
  maskQuestion,
  slimQuestion,
  serializeState,
  nextQuestionRound,
  currentQuestionRound,
  type LiveQuestionFull,
  type LiveSessionState,
} from "@/lib/live-session-state"
import { loadLiveSnapshotPresence } from "@/lib/live-presence"

// ---- Emit: ghi DB (lịch sử) + phát realtime ----
async function emit(
  sessionId: string,
  type: string,
  opts: {
    studentId?: string | null
    studentName?: string | null
    questionId?: string | null
    payload?: Record<string, unknown> | null
    livePayload?: Record<string, unknown> | null
  } = {},
) {
  const id = randomUUID()
  const createdAt = new Date()
  const event = {
    id,
    sessionId,
    studentId: opts.studentId ?? null,
    questionId: opts.questionId ?? null,
    eventType: type,
    payload: opts.payload ?? null,
    createdAt,
  }
  try {
    await db.insert(sessionEvents).values(event)
  } catch (err) {
    console.error("[live] emit persist failed", type, err)
  }
  publish(sessionId, {
    id: event.id,
    type,
    studentId: event.studentId,
    studentName: opts.studentName ?? null,
    questionId: event.questionId,
    payload: (opts.livePayload ?? event.payload) as Record<string, unknown> | undefined,
    createdAt: event.createdAt.toISOString(),
  })
}

// Phát realtime nhanh (không lưu DB) — dùng cho tín hiệu tần suất cao (fullscreen, tick).
function publishLight(sessionId: string, type: string, payload: Record<string, unknown>, studentId?: string, studentName?: string) {
  publish(sessionId, {
    id: randomUUID(),
    type,
    studentId: studentId ?? null,
    studentName: studentName ?? null,
    payload,
    createdAt: new Date().toISOString(),
  })
}

// ---- Nạp câu hỏi cho quiz từ một bài ----
async function loadQuizQuestions(lessonId: string, defaultTimeSec: number): Promise<LiveQuestionFull[]> {
  await ensureSchema()
  const rows = await db
    .select({
      id: questions.id,
      type: questions.type,
      content: questions.content,
      bodyHtml: questions.bodyHtml,
      timeLimitSec: questions.timeLimitSec,
      knowledgePointId: questions.knowledgePointId,
      order: questions.order,
      createdAt: questions.createdAt,
    })
    .from(questions)
    .where(and(eq(questions.lessonId, lessonId), inArray(questions.type, ["MC", "TF", "SA"])))

  if (rows.length === 0) return []

  const typeOrder: Record<string, number> = { MC: 0, TF: 1, SA: 2 }
  const ordered = [...rows].sort((a, b) => {
    const ta = typeOrder[a.type] ?? 3
    const tb = typeOrder[b.type] ?? 3
    if (ta !== tb) return ta - tb
    if (a.order !== b.order) return a.order - b.order
    return a.createdAt.getTime() - b.createdAt.getTime()
  })

  const kps = await db
    .select({ id: knowledgePoints.id, order: knowledgePoints.order, content: knowledgePoints.content })
    .from(knowledgePoints)
    .where(eq(knowledgePoints.lessonId, lessonId))
    .orderBy(asc(knowledgePoints.order))
  const kpContent = new Map(kps.map((k) => [k.id, k.content]))

  const opts = await db
    .select()
    .from(questionOptions)
    .where(inArray(questionOptions.questionId, ordered.map((r) => r.id)))
    .orderBy(asc(questionOptions.order))

  return ordered.map((r, index) => {
    const qOpts = opts.filter((o) => o.questionId === r.id)
    const correctOptionIds = qOpts.filter((o) => o.isCorrect).map((o) => o.id)
    const correctText = r.type === "SA" ? (qOpts.find((o) => o.isCorrect)?.content ?? null) : null
    return {
      id: r.id,
      index,
      type: r.type as "MC" | "TF" | "SA",
      content: r.content,
      bodyHtml: r.bodyHtml ?? null,
      knowledgePointContent: r.knowledgePointId ? (kpContent.get(r.knowledgePointId) ?? "") : "",
      options: qOpts.map((o) => ({ id: o.id, content: o.content, bodyHtml: o.bodyHtml ?? null, order: o.order })),
      timeLimitSec: r.timeLimitSec ?? defaultTimeSec,
      correctOptionIds,
      correctText,
    }
  })
}

const restoring = new Map<string, Promise<LiveSessionState | null>>()

async function ensureLiveState(sessionId: string): Promise<LiveSessionState | null> {
  const existing = getLiveState(sessionId)
  if (existing) return existing
  const inflight = restoring.get(sessionId)
  if (inflight) return inflight
  const p = restoreLiveState(sessionId).finally(() => restoring.delete(sessionId))
  restoring.set(sessionId, p)
  return p
}

async function loadClassStudentIds(classId: string): Promise<Set<string>> {
  const rows = await db
    .select({ studentId: classStudents.studentId })
    .from(classStudents)
    .where(eq(classStudents.classId, classId))
  return new Set(rows.map((r) => r.studentId))
}

async function assertLiveClassMember(state: LiveSessionState, sessionId: string, studentId: string) {
  if (state.classStudentIds?.has(studentId)) return
  const [ok] = await db
    .select({ studentId: classStudents.studentId })
    .from(sessions)
    .innerJoin(classStudents, eq(classStudents.classId, sessions.classId))
    .where(and(eq(sessions.id, sessionId), eq(classStudents.studentId, studentId)))
    .limit(1)
  if (!ok) throw new Error("Bạn không được phép vào phiên này. Vui lòng kiểm tra xem bạn có thuộc lớp không.")
  if (!state.classStudentIds) state.classStudentIds = new Set()
  state.classStudentIds.add(studentId)
}

function assertLiveAnswerShape(q: LiveQuestionFull, answer: string) {
  const optionIds = new Set(q.options.map((o) => o.id))
  if (q.type === "MC") {
    if (!optionIds.has(answer)) throw new Error("Lựa chọn không hợp lệ")
    return
  }
  if (q.type === "TF") {
    const ids = answer ? answer.split(",").filter(Boolean) : []
    for (const id of ids) {
      if (!optionIds.has(id)) throw new Error("Lựa chọn không hợp lệ")
    }
    return
  }
  if (q.type === "SA") {
    if (answer.length > 200) throw new Error("Câu trả lời quá dài")
  }
}

async function restoreLiveState(sessionId: string): Promise<LiveSessionState | null> {
  const again = getLiveState(sessionId)
  if (again) return again

  const [s] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!s || s.status !== "active") return null
  const snap = (s.resumeSnapshot as {
    lessonId?: string
    defaultTimeSec?: number
    currentIndex?: number
    phase?: string
    rounds?: Record<string, number>
  } | null) ?? null
  if (!snap?.lessonId) return null

  try {
    const qs = await loadQuizQuestions(snap.lessonId, snap.defaultTimeSec ?? 30)
    if (!qs || qs.length === 0) return null
    const state = initLiveState(sessionId, qs)
    state.classStudentIds = await loadClassStudentIds(s.classId)
    state.currentIndex = snap.currentIndex ?? -1
    state.phase = (snap.phase as LiveSessionState["phase"]) ?? "lobby"
    if (snap.rounds) {
      for (const [qid, r] of Object.entries(snap.rounds)) {
        const n = Number(r)
        if (Number.isFinite(n) && n > 0) state.rounds.set(qid, n)
      }
    }
    if (state.currentIndex >= 0 && state.phase === "question") state.questionStartedAt = Date.now()
    if (state.currentIndex >= 0) {
      const q = state.questions[state.currentIndex]
      if (q) {
        if (!state.rounds.has(q.id)) {
          const [maxRow] = await db
            .select({ m: sql<number>`coalesce(max(${liveAnswers.round}), 1)` })
            .from(liveAnswers)
            .where(and(eq(liveAnswers.sessionId, sessionId), eq(liveAnswers.questionId, q.id)))
          state.rounds.set(q.id, Number(maxRow?.m ?? 1))
        }
        await loadRoundAnswers(state, q.id)
      }
    }
    return state
  } catch (err) {
    console.error("ensureLiveState error loading questions:", err)
    return null
  }
}

async function persistSnapshot(sessionId: string, lessonId: string, defaultTimeSec: number, state: LiveSessionState) {
  await db
    .update(sessions)
    .set({
      resumeSnapshot: {
        lessonId,
        defaultTimeSec,
        currentIndex: state.currentIndex,
        phase: state.phase,
        rounds: Object.fromEntries(state.rounds),
      },
      lastActivityAt: new Date(),
    })
    .where(eq(sessions.id, sessionId))
}

// ---- GV: danh sách bài có thể trình chiếu (đã sẵn sàng, có câu MC/TF/SA) ----
export async function getLessonsForQuiz(classId?: string): Promise<QuizLessonOption[]> {
  const teacher = await requireRole("teacher")
  const rows = await db
    .select({
      id: lessons.id,
      title: lessons.title,
      chapterTitle: chapters.title,
      count: sql<number>`count(${questions.id})`,
    })
    .from(lessons)
    .leftJoin(chapters, eq(chapters.id, lessons.chapterId))
    .innerJoin(questions, and(eq(questions.lessonId, lessons.id), inArray(questions.type, ["MC", "TF", "SA"])))
    .where(
      and(
        eq(lessons.teacherId, teacher.id),
        eq(lessons.status, "ready"),
        classId
          ? or(isNull(lessons.classId), eq(lessons.classId, classId))
          : isNull(lessons.classId),
      ),
    )
    .groupBy(lessons.id, lessons.title, chapters.title, chapters.order, lessons.order)
    .orderBy(asc(chapters.order), asc(lessons.order))
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    chapterTitle: r.chapterTitle ?? "Bài của lớp",
    questionCount: Number(r.count),
  }))
}

// ---- GV: bắt đầu phiên trình chiếu quiz ----
export async function startQuizSession(input: {
  classId: string
  lessonId: string
  defaultTimeSec: number
}): Promise<{ sessionId: string }> {
  const teacher = await requireRole("teacher")
  const cls = await db
    .select()
    .from(classes)
    .where(and(eq(classes.id, input.classId), eq(classes.teacherId, teacher.id)))
    .limit(1)
  if (cls.length === 0) throw new Error("Không tìm thấy lớp học")

  const defaultTimeSec = Math.max(5, Math.min(600, Math.round(input.defaultTimeSec || 30)))
  const qs = await loadQuizQuestions(input.lessonId, defaultTimeSec)
  if (qs.length === 0) throw new Error("Bài học chưa có câu hỏi trắc nghiệm để trình chiếu")

  // Kết thúc phiên active cũ của lớp
  await db
    .update(sessions)
    .set({ status: "ended", endedAt: new Date() })
    .where(and(eq(sessions.classId, input.classId), eq(sessions.status, "active")))

  const sessionId = randomUUID()
  await db.insert(sessions).values({
    id: sessionId,
    classId: input.classId,
    teacherId: teacher.id,
    status: "active",
    resumeSnapshot: { lessonId: input.lessonId, defaultTimeSec, currentIndex: -1, phase: "lobby" },
  })
  const state = initLiveState(sessionId, qs)
  state.classStudentIds = await loadClassStudentIds(input.classId)
  revalidatePath(`/teacher/classes/${input.classId}`)
  return { sessionId }
}

// ---- GV: soạn phiên nháp (để dạy sau) ----
export async function createDraftSession(input: {
  classId: string
  lessonId: string
  defaultTimeSec: number
}): Promise<{ sessionId: string }> {
  const teacher = await requireRole("teacher")
  const [cls] = await db
    .select()
    .from(classes)
    .where(and(eq(classes.id, input.classId), eq(classes.teacherId, teacher.id)))
    .limit(1)
  if (!cls) throw new Error("Không tìm thấy lớp học")

  const defaultTimeSec = Math.max(5, Math.min(600, Math.round(input.defaultTimeSec || 30)))
  const qs = await loadQuizQuestions(input.lessonId, defaultTimeSec)
  if (qs.length === 0) throw new Error("Bài học chưa có câu hỏi trắc nghiệm để trình chiếu")

  const sessionId = randomUUID()
  // status='created' => HS KHÔNG thấy (chỉ query status='active'), GV có thể kích hoạt sau.
  await db.insert(sessions).values({
    id: sessionId,
    classId: input.classId,
    teacherId: teacher.id,
    status: "created",
    resumeSnapshot: { lessonId: input.lessonId, defaultTimeSec, currentIndex: -1, phase: "lobby" },
  })
  revalidatePath(`/teacher/classes/${input.classId}`)
  return { sessionId }
}

// ---- GV: danh sách phiên nháp của lớp ----
export async function getDraftSessions(classId: string): Promise<DraftSessionDto[]> {
  const teacher = await requireRole("teacher")
  const rows = await db
    .select({
      id: sessions.id,
      snapshot: sessions.resumeSnapshot,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.classId, classId),
        eq(sessions.teacherId, teacher.id),
        eq(sessions.status, "created"),
      ),
    )
    .orderBy(asc(sessions.createdAt))

  const drafts: DraftSessionDto[] = []
  for (const r of rows) {
    try {
      const snap = (r.snapshot as { lessonId?: string; defaultTimeSec?: number } | null) ?? null
      if (!snap?.lessonId) continue
      const [lesson] = await db
        .select({ title: lessons.title, chapterTitle: chapters.title })
        .from(lessons)
        .leftJoin(chapters, eq(chapters.id, lessons.chapterId))
        .where(eq(lessons.id, snap.lessonId))
        .limit(1)
      if (!lesson) continue
      const qs = await loadQuizQuestions(snap.lessonId, snap.defaultTimeSec ?? 30)
      if (!qs || qs.length === 0) continue
      drafts.push({
        id: r.id,
        lessonTitle: lesson.title,
        chapterTitle: lesson.chapterTitle ?? "Bài của lớp",
        questionCount: qs.length,
        defaultTimeSec: snap.defaultTimeSec ?? 30,
        createdAt: r.createdAt.toISOString(),
      })
    } catch (err) {
      console.error("Error loading draft session:", err)
      continue
    }
  }
  return drafts
}

// ---- GV: kích hoạt phiên nháp thành phiên đang dạy ----
export async function activateDraftSession(sessionId: string): Promise<{ sessionId: string }> {
  const teacher = await requireRole("teacher")
  const [s] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.teacherId, teacher.id)))
    .limit(1)
  if (!s) throw new Error("Không tìm thấy phiên")
  if (s.status !== "created") throw new Error("Phiên này không còn ở trạng thái nháp")

  const snap = (s.resumeSnapshot as { lessonId?: string; defaultTimeSec?: number } | null) ?? null
  if (!snap?.lessonId) throw new Error("Phiên nháp không hợp lệ")
  const qs = await loadQuizQuestions(snap.lessonId, snap.defaultTimeSec ?? 30)
  if (qs.length === 0) throw new Error("Bài học không còn câu hỏi để trình chiếu")

  // Kết thúc phiên active cũ của lớp
  await db
    .update(sessions)
    .set({ status: "ended", endedAt: new Date() })
    .where(and(eq(sessions.classId, s.classId), eq(sessions.status, "active")))

  await db
    .update(sessions)
    .set({
      status: "active",
      resumeSnapshot: { lessonId: snap.lessonId, defaultTimeSec: snap.defaultTimeSec ?? 30, currentIndex: -1, phase: "lobby" },
      lastActivityAt: new Date(),
    })
    .where(eq(sessions.id, sessionId))
  const state = initLiveState(sessionId, qs)
  state.classStudentIds = await loadClassStudentIds(s.classId)
  revalidatePath(`/teacher/classes/${s.classId}`)
  return { sessionId }
}

// ---- GV: xoá phiên nháp ----
export async function deleteDraftSession(sessionId: string): Promise<void> {
  const teacher = await requireRole("teacher")
  const [s] = await db
    .select({ classId: sessions.classId, status: sessions.status })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.teacherId, teacher.id)))
    .limit(1)
  if (!s) throw new Error("Không tìm thấy phiên")
  if (s.status !== "created") throw new Error("Chỉ xoá được phiên nháp")
  await db.delete(sessions).where(eq(sessions.id, sessionId))
  revalidatePath(`/teacher/classes/${s.classId}`)
}

// ---- Snapshot cho client khi kết nối ----
export async function getLiveQuizSnapshot(sessionId: string) {
  const user = await getCurrentUser()
  if (!user) throw new Error("Chưa đăng nhập")
  // SEC-03: chỉ chủ phiên hoặc học sinh thuộc lớp của phiên mới xem được
  // snapshot (trước đây bất kỳ tài khoản đăng nhập nào cũng đọc được).
  await assertSessionAccess(sessionId, user)
  const state = await ensureLiveState(sessionId)
  const [s] = await db
    .select({ classId: sessions.classId, className: classes.name, teacherId: sessions.teacherId, status: sessions.status })
    .from(sessions)
    .innerJoin(classes, eq(classes.id, sessions.classId))
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!s) throw new Error("Không tìm thấy phiên")

  if (!state) {
    if (s.status === "ended") {
      return {
        sessionId,
        className: s.className,
        status: s.status,
        isTeacher: s.teacherId === user.id,
        phase: "ended" as const,
        currentIndex: -1,
        total: 0,
        questionStartedAt: null,
        serverNow: Date.now(),
        joinedCount: 0,
        joined: [],
        answers: [],
        notFullscreen: [],
        question: null,
        revealed: null,
        teacherExtras: null,
        error: null,
      }
    }
    console.error("getLiveQuizSnapshot: state is null but status is", s.status)
    const error =
      s.status === "created"
        ? "Phiên này đang ở trạng thái nháp — hãy kích hoạt phiên trước khi mở bảng điều khiển."
        : "Phiên thiếu dữ liệu bài học/câu hỏi nên không khôi phục được. Hãy kết thúc và mở lớp lại."
    return {
      sessionId,
      className: s.className,
      status: s.status,
      isTeacher: s.teacherId === user.id,
      phase: "lobby" as const,
      currentIndex: -1,
      total: 0,
      questionStartedAt: null,
      serverNow: Date.now(),
      joinedCount: 0,
      joined: [],
      answers: [],
      notFullscreen: [],
      question: null,
      revealed: null,
      teacherExtras: null,
      error,
    }
  }

  const isTeacher = s.teacherId === user.id
  const current = state.currentIndex >= 0 ? state.questions[state.currentIndex] : null

  // Cột Đúng/Sai/Chưa phải giống nhau ở mọi instance: joined + answers lấy
  // từ DB (nguồn thật duy nhất xuyên instance) thay vì RAM của instance
  // đang phục vụ request. Lỗi DB thì rớt về RAM cũ, không làm hỏng snapshot.
  const base = serializeState(state)
  let presence: Awaited<ReturnType<typeof loadLiveSnapshotPresence>> | null = null
  try {
    presence = await loadLiveSnapshotPresence(
      sessionId,
      current?.id ?? null,
      current ? currentQuestionRound(state, current.id) : 1,
    )
  } catch (err) {
    console.error("[live] snapshot presence fallback to RAM", err)
  }

  return {
    sessionId,
    className: s.className,
    status: s.status,
    isTeacher,
    ...base,
    joined: presence?.joined ?? base.joined,
    joinedCount: presence?.joinedCount ?? base.joinedCount,
    answers: presence?.answers ?? base.answers,
    // câu hiện tại (HS: che đáp án; GV: kèm đáp án + câu kế tiếp)
    question: current ? maskQuestion(current) : null,
    revealed:
      state.phase === "revealed" && current
        ? { correctOptionIds: current.correctOptionIds, correctText: current.correctText }
        : null,
    teacherExtras:
      isTeacher
        ? {
            current: current ? { correctOptionIds: current.correctOptionIds, correctText: current.correctText } : null,
            next:
              state.currentIndex + 1 < state.total
                ? slimQuestion(state.questions[state.currentIndex + 1])
                : null,
          }
        : null,
    error: null,
  }
}

async function requireOwner(sessionId: string) {
  const teacher = await getCurrentUser()
  if (!teacher) throw new Error("Chưa đăng nhập")
  if (teacher.role !== "teacher") throw new Error("Không có quyền")
  const [s] = await db.select().from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.teacherId, teacher.id))).limit(1)
  if (!s) throw new Error("Không tìm thấy phiên")
  return { teacher, session: s }
}

// ---- GV: chuyển tới câu hỏi thứ index ----
export async function goToQuestion(sessionId: string, index: number) {
  const { session } = await requireOwner(sessionId)
  const state = await ensureLiveState(sessionId)
  if (!state) throw new Error("Phiên không hoạt động")
  if (index < 0 || index >= state.total) throw new Error("Chỉ số câu hỏi không hợp lệ")

  const q = state.questions[index]
  nextQuestionRound(state, q.id)
  state.currentIndex = index
  state.phase = "question"
  state.questionStartedAt = Date.now()
  state.answers.clear()
  await loadRoundAnswers(state, q.id)
  const snap = (session.resumeSnapshot as { lessonId: string; defaultTimeSec: number }) ?? { lessonId: "", defaultTimeSec: 30 }
  await persistSnapshot(sessionId, snap.lessonId, snap.defaultTimeSec, state)
  
  const question = maskQuestion(q)
  const startedAt = state.questionStartedAt
  const serverNow = Date.now()
  const next = index + 1 < state.total ? slimQuestion(state.questions[index + 1]) : null
  await emit(sessionId, "question_changed", {
    questionId: q.id,
    payload: {
      index,
      total: state.total,
      startedAt,
      serverNow,
    },
    livePayload: {
      index,
      total: state.total,
      question,
      next,
      startedAt,
      serverNow,
    },
  })
  return {
    index,
    total: state.total,
    question,
    next,
    startedAt,
    serverNow,
  }
}

// ---- GV: hiện đáp án câu hiện tại ----
export async function revealCurrent(sessionId: string, expectedIndex?: number) {
  const { session } = await requireOwner(sessionId)
  const state = await ensureLiveState(sessionId)
  if (!state || state.currentIndex < 0) throw new Error("Chưa có câu hỏi")
  if (state.phase !== "question") {
    const q = state.questions[state.currentIndex]
    return {
      revealed: false as const,
      correctOptionIds: q?.correctOptionIds ?? [],
      correctText: q?.correctText ?? null,
    }
  }
  if (expectedIndex != null && expectedIndex !== state.currentIndex) {
    const q = state.questions[state.currentIndex]
    return {
      revealed: false as const,
      correctOptionIds: q?.correctOptionIds ?? [],
      correctText: q?.correctText ?? null,
    }
  }
  state.phase = "revealed"
  const q = state.questions[state.currentIndex]
  const snap = (session.resumeSnapshot as { lessonId: string; defaultTimeSec: number }) ?? { lessonId: "", defaultTimeSec: 30 }
  await persistSnapshot(sessionId, snap.lessonId, snap.defaultTimeSec, state)
  const revealed = { correctOptionIds: q.correctOptionIds, correctText: q.correctText }
  await emit(sessionId, "revealed", {
    questionId: q.id,
    payload: { index: state.currentIndex, ...revealed },
  })
  return { revealed: true as const, ...revealed }
}

// ---- GV: kết thúc phiên ----
export async function endQuizSession(sessionId: string): Promise<void> {
  const { session } = await requireOwner(sessionId)
  await db.update(sessions).set({ status: "ended", endedAt: new Date() }).where(eq(sessions.id, sessionId))
  const state = getLiveState(sessionId)
  if (state) state.phase = "ended"
  await emit(sessionId, "session_ended", {})
  clearLiveState(sessionId)
  revalidatePath(`/teacher/classes/${session.classId}`)
}

// ---- HS: tham gia ----
export async function joinQuiz(sessionId: string): Promise<void> {
  const student = await requireRole("student")
  const state = await ensureLiveState(sessionId)
  if (!state) {
    console.error("joinQuiz: ensureLiveState returned null for", sessionId)
    throw new Error("Phiên học không tồn tại hoặc đã kết thúc")
  }
  await assertLiveClassMember(state, sessionId, student.id)

  state.joined.set(student.id, { name: student.name, online: true })
  const joinedCount = [...state.joined.values()].filter((s) => s.online).length
  await emit(sessionId, "student_joined", {
    studentId: student.id,
    studentName: student.name,
    payload: { joinedCount },
  })
}

// ---- HS: gửi câu trả lời ----
export async function submitLiveAnswer(
  sessionId: string,
  questionId: string,
  answer: string,
): Promise<{ correct: boolean }> {
  const student = await requireRole("student")
  const state = await ensureLiveState(sessionId)
  if (!state) throw new Error("Phiên không hoạt động")
  await assertLiveClassMember(state, sessionId, student.id)
  if (state.phase !== "question") throw new Error("Đã hết thời gian trả lời")
  const q = state.questions[state.currentIndex]
  if (!q || q.id !== questionId) throw new Error("Câu hỏi không khớp")
  if (state.answers.has(student.id)) throw new Error("Bạn đã trả lời")
  if (q.timeLimitSec && state.questionStartedAt != null) {
    const elapsed = Date.now() - state.questionStartedAt
    if (elapsed > q.timeLimitSec * 1000 + 1500) throw new Error("Đã hết thời gian")
  }
  assertLiveAnswerShape(q, answer)

  const correct = gradeLiveQuestion(q, answer)
  const round = currentQuestionRound(state, q.id)
  const responseMs =
    state.questionStartedAt != null ? Math.max(0, Date.now() - state.questionStartedAt) : null
  const inserted = await db
    .insert(liveAnswers)
    .values({
      sessionId,
      questionId,
      studentId: student.id,
      round,
      answer,
      isCorrect: correct,
      responseMs,
    })
    .onConflictDoNothing()
    .returning({ studentId: liveAnswers.studentId })
  if (inserted.length === 0) throw new Error("Bạn đã trả lời")

  state.answers.set(student.id, { studentId: student.id, name: student.name, answer, correct, at: Date.now() })
  if (!state.joined.has(student.id)) state.joined.set(student.id, { name: student.name, online: true })

  await emit(sessionId, "answer_submitted", {
    studentId: student.id,
    studentName: student.name,
    questionId,
    payload: { correct, index: state.currentIndex },
  })
  return { correct }
}

// ---- HS: báo trạng thái fullscreen ----
export async function reportFullscreen(sessionId: string, isFullscreen: boolean): Promise<void> {
  const student = await requireRole("student")
  const state = getLiveState(sessionId)
  if (!state) return
  if (isFullscreen) state.notFullscreen.delete(student.id)
  else state.notFullscreen.set(student.id, student.name)
  publishLight(sessionId, "fullscreen_changed", { isFullscreen }, student.id, student.name)
}

function gradeLiveQuestion(q: LiveQuestionFull, answer: string): boolean {
  const options = q.options.map((o) => ({
    id: o.id,
    content: o.content,
    isCorrect: q.correctOptionIds.includes(o.id) || (q.type === "SA" && q.correctText != null && o.content === q.correctText),
  }))
  if (q.type === "SA" && options.length === 0 && q.correctText) {
    options.push({ id: "sa", content: q.correctText, isCorrect: true })
  }
  return gradeLive({ type: q.type, answer, options })
}

async function loadRoundAnswers(state: LiveSessionState, questionId: string): Promise<void> {
  const round = currentQuestionRound(state, questionId)
  const rows = await db
    .select()
    .from(liveAnswers)
    .where(
      and(
        eq(liveAnswers.sessionId, state.sessionId),
        eq(liveAnswers.questionId, questionId),
        eq(liveAnswers.round, round),
      ),
    )
  state.answers.clear()
  for (const row of rows) {
    const name = state.joined.get(row.studentId)?.name ?? ""
    state.answers.set(row.studentId, {
      studentId: row.studentId,
      name,
      answer: row.answer ?? "",
      correct: row.isCorrect,
      at: row.answeredAt.getTime(),
    })
  }
}
