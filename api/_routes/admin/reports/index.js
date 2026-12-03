/**
 * GET /api/admin/reports
 * Aggregates learner quiz statistics, pending question counts, and per-learner summaries
 * with strand/date filtering and optional CSV download export.
 */
import { getUserFromRequest, json } from "../../../_lib/supabase.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return json(res, 405, { error: "Method not allowed" });
  }

  const { user, profile, client, error: authError } = await getUserFromRequest(req);
  if (authError || !user) {
    return json(res, 401, { error: authError || "Authentication required" });
  }

  if (profile?.role !== "Teacher" && profile?.role !== "Admin") {
    return json(res, 403, { error: "Forbidden: Teacher or Admin role required" });
  }

  const { strand_id, start_date, end_date, format } = req.query;

  // TC-RPT-03: Validate date range
  if (start_date && end_date) {
    const start = new Date(start_date);
    const end = new Date(end_date);
    if (end < start) {
      return json(res, 400, { error: "End date must be after start date" });
    }
  }

  try {
    // 1 & 2. Fetch dashboard counts and filtered attempts in parallel
    let query = client
      .from("quiz_attempts")
      .select(`
        attempt_id,
        learner_id,
        question_set_id,
        score,
        total_questions,
        completed_at,
        profiles (display_name),
        question_sets (
          title,
          strand_id,
          learning_strands (code, name)
        )
      `)
      .order("completed_at", { ascending: false });

    if (start_date) {
      query = query.gte("completed_at", new Date(start_date).toISOString());
    }
    if (end_date) {
      const end = new Date(end_date);
      end.setHours(23, 59, 59, 999);
      query = query.lte("completed_at", end.toISOString());
    }

    const [
      { count: learnersCount },
      { count: pendingQsCount },
      { data: strandsData },
      { data: rawAttempts, error: attErr }
    ] = await Promise.all([
      client.from("profiles").select("*", { count: "exact", head: true }).eq("role", "Learner"),
      client.from("questions").select("*", { count: "exact", head: true }).eq("status", "Pending"),
      client.from("learning_strands").select("strand_id, code, name, display_order").eq("is_active", true).order("display_order", { ascending: true }),
      query
    ]);

    if (attErr) return json(res, 500, { error: attErr.message });

    const allAttempts = rawAttempts || [];
    let attempts = allAttempts;
    if (strand_id) {
      attempts = allAttempts.filter(
        a => a.question_sets?.strand_id === strand_id || a.question_sets?.learning_strands?.code === strand_id
      );
    }

    // 3. Compute summaries & per-strand benchmarks
    const learnerMap = new Map();
    const strandBucketMap = new Map();
    let totalScoreSum = 0;
    let totalQuestionsSum = 0;

    for (const a of allAttempts) {
      const sId = a.question_sets?.strand_id;
      if (sId) {
        if (!strandBucketMap.has(sId)) {
          strandBucketMap.set(sId, { score: 0, total: 0, count: 0 });
        }
        const b = strandBucketMap.get(sId);
        b.score += a.score;
        b.total += a.total_questions;
        b.count++;
      }
    }

    for (const a of attempts) {
      const name = a.profiles?.display_name || "Anonymous Learner";
      if (!learnerMap.has(name)) {
        learnerMap.set(name, { name, attempts: 0, total_score: 0, total_possible: 0 });
      }
      const item = learnerMap.get(name);
      item.attempts++;
      item.total_score += a.score;
      item.total_possible += a.total_questions;

      totalScoreSum += a.score;
      totalQuestionsSum += a.total_questions;
    }

    const learnerSummaries = Array.from(learnerMap.values()).map(l => ({
      learner: l.name,
      attempts: l.attempts,
      avg: l.total_possible ? Math.round((l.total_score / l.total_possible) * 100) : 0
    }));

    const strandAverages = (strandsData || []).map(st => {
      const bucket = strandBucketMap.get(st.strand_id);
      return {
        strand_id: st.strand_id,
        code: st.code,
        name: st.name,
        avg: bucket && bucket.total ? Math.round((bucket.score / bucket.total) * 100) : 0,
        attempts_count: bucket ? bucket.count : 0
      };
    });

    const overallAvgScore = totalQuestionsSum
      ? Math.round((totalScoreSum / totalQuestionsSum) * 100)
      : 0;

    // CSV format export support (TC-RPT-02)
    if (format === "csv") {
      let csv = "Learner,Attempts,Average Score (%)\n";
      for (const row of learnerSummaries) {
        csv += `"${row.learner.replace(/"/g, '""')}",${row.attempts},${row.avg}\n`;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", 'attachment; filename="alamin_report.csv"');
      return res.end(csv);
    }

    return json(res, 200, {
      stats: {
        learners_count: learnersCount || 0,
        pending_questions: pendingQsCount || 0,
        average_score: overallAvgScore,
        strand_averages: strandAverages
      },
      learners: learnerSummaries,
      attempts_count: attempts.length
    });
  } catch (err) {
    return json(res, 500, { error: err.message });
  }
}

