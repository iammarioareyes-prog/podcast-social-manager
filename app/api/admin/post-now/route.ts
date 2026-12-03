import { NextResponse } from "next/server";
import { createAgentSupabaseClient, markDriveIdsAsPosted, getDriveAccessToken } from "@/lib/agent-utils";

const GRAPH = "https://graph.facebook.com/v21.0";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://iamm-podcast-mgr-v1.vercel.app";

/**
 * GET /api/admin/post-now
 *
 * One-shot admin endpoint: finds ALL scheduled/stuck posts for today that
 * haven't been published yet and posts them all IN PARALLEL so the total
 * execution time is bounded by the slowest single post, not post count × time.
 */
export async function GET() {
  try {
    return await runPostNow();
  } catch (err) {
    const msg = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
    console.error("[post-now] Unhandled crash:", msg);
    return NextResponse.json({ error: "post-now crashed", detail: msg }, { status: 500 });
  }
}

async function runPostNow() {
  const supabase = createAgentSupabaseClient();
  const now = new Date();

  // ── Resolve pending Instagram containers from prior runs ─────────────────
  // Vercel Hobby caps at 60s, so Instagram's CDN often isn't done in time.
  // We store the container ID and finish publishing on the next cron run.
  await resolveInstagramPending(supabase);

  // Look back up to 30 days so missed posts are never stranded.
  const lookbackStart = new Date(now);
  lookbackStart.setUTCDate(lookbackStart.getUTCDate() - 30);

  // Reset ALL failed OR stuck-publishing posts within the lookback window so
  // they get retried. "publishing" posts get stuck when a prior invocation
  // timed out before it could write the final status.
  await supabase
    .from("posts")
    .update({ status: "scheduled", updated_at: now.toISOString() })
    .in("status", ["failed", "publishing"])
    .gte("scheduled_at", lookbackStart.toISOString())
    .lte("scheduled_at", now.toISOString());

  const { data: posts, error } = await supabase
    .from("posts")
    .select("*")
    .in("status", ["scheduled", "publishing"])
    .gte("scheduled_at", lookbackStart.toISOString())
    .lte("scheduled_at", now.toISOString()) // any overdue post, not just today's
    .order("scheduled_at", { ascending: true });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  if (!posts || posts.length === 0) {
    return NextResponse.json({
      success: true,
      posted: 0,
      message: "No unposted scheduled posts found for today",
    });
  }

  // Claim all posts atomically before any posting begins
  const postIds = posts.map((p) => p.id);
  await supabase
    .from("posts")
    .update({ status: "publishing", updated_at: now.toISOString() })
    .in("id", postIds);

  // ── Post ALL posts in parallel ────────────────────────────────────────────
  // Total time = max(individual post time) rather than sum.
  const postResults = await Promise.allSettled(
    posts.map(async (post) => {
      const captions = (post.captions_json as Record<string, string>) || {};
      const videoUrl = post.content_url;

      // Build caption from guest name stored in description ("Guest: <name>").
      // This is the fallback when no AI-generated caption exists in captions_json.
      const guestName = (post.description || "").replace(/^Guest:\s*/i, "").trim();
      const defaultCaption = guestName
        ? `${post.title}\n\n${guestName} drops knowledge on the I Am Mario Areyes Podcast. You don't want to miss this one. 🎙️\n\nFull convo → link in bio`
        : post.title;

      // Prefer AI captions from captions_json; fall through to the template.
      // NOTE: never use post.description as a caption — it holds internal metadata ("Guest: X").
      const igCaption  = captions.instagram || defaultCaption;
      const ytDesc     = captions.youtube   || defaultCaption;
      const ttTitle    = captions.tiktok    || post.title;

      if (!videoUrl) {
        await supabase.from("posts").update({ status: "failed" }).eq("id", post.id);
        return { postId: post.id, title: post.title, error: "No content_url" };
      }

      const [igRes, ttRes, ytRes] = await Promise.allSettled([
        callPlatform(`${APP_URL}/api/instagram/post`, {
          postId: post.id,
          caption: igCaption,
          videoUrl,
        }),
        callPlatform(`${APP_URL}/api/tiktok/post`, {
          postId: post.id,
          title: ttTitle,
          videoUrl,
        }),
        callPlatform(`${APP_URL}/api/youtube/upload`, {
          postId: post.id,
          title: post.title,
          description: ytDesc,
          tags: post.hashtags || [],
          videoUrl,
          driveFileId: post.drive_file_id || undefined,
        }),
      ]);

      const platformPostIds: Record<string, string> = {};
      if (igRes.status === "fulfilled") {
        if (igRes.value.mediaId) {
          platformPostIds.instagram = igRes.value.mediaId;
        } else if (igRes.value.pendingContainerId) {
          // Instagram's CDN still processing — save container ID; next cron publishes it
          platformPostIds.instagram_pending = igRes.value.pendingContainerId;
          if (igRes.value.permissionId) platformPostIds.instagram_drive_perm = igRes.value.permissionId;
          if (igRes.value.driveFileId)  platformPostIds.instagram_drive_file  = igRes.value.driveFileId;
        }
      }
      if (ttRes.status === "fulfilled" && ttRes.value.publishId)  platformPostIds.tiktok   = ttRes.value.publishId;
      if (ytRes.status === "fulfilled" && ytRes.value.videoId)   platformPostIds.youtube   = ytRes.value.videoId;

      const succeeded = [igRes, ttRes, ytRes].filter((r) => r.status === "fulfilled").length;
      const newStatus = succeeded === 0 ? "failed" : "published";

      await supabase.from("posts").update({
        status: newStatus,
        published_at: succeeded > 0 ? now.toISOString() : null,
        platform_post_ids: platformPostIds,
        updated_at: now.toISOString(),
      }).eq("id", post.id);

      if (post.drive_file_id && succeeded > 0) {
        await markDriveIdsAsPosted(supabase, [post.drive_file_id]);
      }

      return {
        postId: post.id,
        title: post.title,
        status: newStatus,
        platformResults: {
          instagram: igRes.status === "fulfilled" ? "ok" : (igRes as PromiseRejectedResult).reason?.message || "failed",
          tiktok:    ttRes.status === "fulfilled" ? "ok" : (ttRes as PromiseRejectedResult).reason?.message || "failed",
          youtube:   ytRes.status === "fulfilled" ? "ok" : (ytRes as PromiseRejectedResult).reason?.message || "failed",
        },
      };
    })
  );

  const results = postResults.map((r) =>
    r.status === "fulfilled" ? r.value : { error: r.reason?.message }
  );

  return NextResponse.json({ success: true, posted: posts.length, results });
}

async function resolveInstagramPending(supabase: ReturnType<typeof createAgentSupabaseClient>) {
  const lookback = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: posts } = await supabase
    .from("posts")
    .select("id, platform_post_ids, drive_file_id")
    .gte("published_at", lookback);

  const pending = (posts || []).filter(
    (p) => p.platform_post_ids?.instagram_pending && !p.platform_post_ids?.instagram
  );
  if (pending.length === 0) return;

  console.log(`[IG-pending] Checking ${pending.length} pending container(s)…`);

  const { data: conn } = await supabase
    .from("platform_connections")
    .select("access_token, platform_user_id, metadata")
    .eq("platform", "instagram")
    .eq("is_connected", true)
    .single();

  if (!conn?.access_token) {
    console.error("[IG-pending] Instagram not connected — skipping pending resolution");
    return;
  }

  const token = conn.access_token;
  const igId = (conn.metadata as Record<string, string> | null)?.instagram_account_id || conn.platform_user_id;

  for (const post of pending) {
    const ids = post.platform_post_ids as Record<string, string>;
    const containerId = ids.instagram_pending;
    const permissionId = ids.instagram_drive_perm;
    const driveFileId = ids.instagram_drive_file || post.drive_file_id;

    try {
      const statusRes = await fetch(`${GRAPH}/${containerId}?fields=status_code&access_token=${token}`);
      const { status_code } = await statusRes.json() as { status_code: string };
      console.log(`[IG-pending] Post ${post.id} container ${containerId}: ${status_code}`);

      if (status_code === "FINISHED") {
        const publishRes = await fetch(`${GRAPH}/${igId}/media_publish`, {
          method: "POST",
          body: new URLSearchParams({ creation_id: containerId, access_token: token }),
        });
        const publishData = await publishRes.json() as { id?: string; error?: { message: string } };

        if (publishRes.ok && !publishData.error) {
          const mediaId = publishData.id!;
          console.log(`[IG-pending] Published post ${post.id}: mediaId=${mediaId}`);

          const updated = { ...ids, instagram: mediaId };
          delete updated.instagram_pending;
          delete updated.instagram_drive_perm;
          delete updated.instagram_drive_file;
          await supabase.from("posts").update({ platform_post_ids: updated }).eq("id", post.id);

          if (driveFileId && permissionId) {
            getDriveAccessToken(supabase).then((tok) => {
              if (!tok) return;
              fetch(
                `https://www.googleapis.com/drive/v3/files/${driveFileId}/permissions/${permissionId}`,
                { method: "DELETE", headers: { Authorization: `Bearer ${tok}` } }
              ).catch(() => {});
            }).catch(() => {});
          }
        } else {
          console.error(`[IG-pending] Publish failed for post ${post.id}:`, JSON.stringify(publishData));
        }
      } else if (status_code === "ERROR" || status_code === "EXPIRED") {
        console.error(`[IG-pending] Container ${containerId} ended with ${status_code} — clearing`);
        const updated = { ...ids };
        delete updated.instagram_pending;
        delete updated.instagram_drive_perm;
        delete updated.instagram_drive_file;
        await supabase.from("posts").update({ platform_post_ids: updated }).eq("id", post.id);

        if (driveFileId && permissionId) {
          getDriveAccessToken(supabase).then((tok) => {
            if (!tok) return;
            fetch(
              `https://www.googleapis.com/drive/v3/files/${driveFileId}/permissions/${permissionId}`,
              { method: "DELETE", headers: { Authorization: `Bearer ${tok}` } }
            ).catch(() => {});
          }).catch(() => {});
        }
      }
      // IN_PROGRESS → leave for the next cron run
    } catch (err) {
      console.error(`[IG-pending] Error resolving post ${post.id}:`, err);
    }
  }
}

async function callPlatform(url: string, body: Record<string, unknown>): Promise<Record<string, string>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 115_000); // 115s hard limit per platform
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } finally {
    clearTimeout(timeout);
  }
}
